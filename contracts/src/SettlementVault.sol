// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";
import {SubscriptionManager} from "./SubscriptionManager.sol";
import {BillingEngine} from "./BillingEngine.sol";
import {ReceivablesRegistry} from "./ReceivablesRegistry.sol";
import {TestBRS, IBRSReceiver} from "./TestBRS.sol";
import {Subscription} from "./Types.sol";

contract SettlementVault is Permissioned, ReentrancyGuard, IBRSReceiver {
    using SafeERC20 for IERC20;

    struct Settlement {
        uint256 paid;
        uint256 held;
        uint256 lastPaidAt;
        uint256 toOwner;
        uint256 toPlatform;
        uint256 refunded;
        address rentRecipient;
        bool released;
    }

    struct PixCredit {
        uint256 subId;
        uint256 period;
        uint256 amount;
    }

    TestBRS public immutable brs;
    SubscriptionManager public immutable subs;
    BillingEngine public immutable billing;
    ReceivablesRegistry public immutable receivables;
    address public immutable platformTreasury;

    mapping(uint256 => mapping(uint256 => Settlement)) private _settlements;
    mapping(bytes32 => PixCredit) public pixCredit;

    event PaymentCredited(
        uint256 indexed subId,
        uint256 indexed period,
        bytes32 indexed pixRef,
        uint256 amount,
        uint256 totalPaid,
        uint256 charge
    );
    event Released(
        uint256 indexed subId,
        uint256 indexed period,
        address indexed rentRecipient,
        uint256 toOwner,
        uint256 toPlatform,
        uint256 held,
        uint256 refundedExcess
    );
    event AmountHeld(uint256 indexed subId, uint256 indexed period, uint256 amount, uint256 totalHeld);
    event HoldResolved(
        uint256 indexed subId, uint256 indexed period, uint256 cleared, uint256 refunded, uint256 toOwner
    );
    event LatePaymentRefunded(uint256 indexed subId, uint256 indexed period, bytes32 indexed pixRef, uint256 amount);

    error OnlyBRS();
    error PeriodNotBilled(uint256 subId, uint256 period);
    error Underpaid(uint256 paid, uint256 charge);
    error DisputeWindowOpen(uint256 until);
    error AlreadyReleased(uint256 subId, uint256 period);
    error InvoiceNotAnchored(uint256 subId, uint256 period);
    error HoldTooLarge(uint256 requested, uint256 available);

    constructor(
        RoleRegistry registry_,
        TestBRS brs_,
        SubscriptionManager subs_,
        BillingEngine billing_,
        ReceivablesRegistry receivables_,
        address platformTreasury_
    ) Permissioned(registry_) {
        brs = brs_;
        subs = subs_;
        billing = billing_;
        receivables = receivables_;
        platformTreasury = platformTreasury_;
    }

    function onBRSMinted(bytes32 pixRef, uint256 amount, bytes calldata data) external nonReentrant {
        if (msg.sender != address(brs)) revert OnlyBRS();
        (uint256 subId, uint256 period) = abi.decode(data, (uint256, uint256));
        BillingEngine.Charge memory c = billing.chargeOf(subId, period);
        if (c.closedAt == 0) revert PeriodNotBilled(subId, period);
        pixCredit[pixRef] = PixCredit(subId, period, amount);
        Settlement storage st = _settlements[subId][period];
        emit PaymentCredited(subId, period, pixRef, amount, st.paid + amount, c.amount);
        if (st.released) {
            st.refunded += amount;
            st.paid += amount;
            _pay(subs.getSubscription(subId).customer, amount);
            emit LatePaymentRefunded(subId, period, pixRef, amount);
            return;
        }
        st.paid += amount;
        st.lastPaidAt = block.timestamp;
    }

    function release(uint256 subId, uint256 period) external nonReentrant onlyMember {
        Settlement storage st = _settlements[subId][period];
        if (st.released) revert AlreadyReleased(subId, period);
        BillingEngine.Charge memory c = billing.chargeOf(subId, period);
        if (c.closedAt == 0) revert PeriodNotBilled(subId, period);
        if (c.invoiceHash == bytes32(0)) revert InvoiceNotAnchored(subId, period);
        if (st.paid < c.amount) revert Underpaid(st.paid, c.amount);
        Subscription memory s = subs.getSubscription(subId);
        uint256 until = st.lastPaidAt + s.terms.disputeWindow;
        if (block.timestamp < until) revert DisputeWindowOpen(until);

        uint256 distributable = c.amount - st.held;
        uint256 fee = distributable < s.terms.platformFee ? distributable : s.terms.platformFee;
        uint256 toOwner = distributable - fee;
        uint256 excess = st.paid - c.amount;
        address owner = receivables.ownerOf(subId, period);

        st.released = true;
        st.rentRecipient = owner;
        st.toOwner = toOwner;
        st.toPlatform = fee;
        st.refunded += excess;

        if (fee > 0) _pay(platformTreasury, fee);
        if (toOwner > 0) _pay(owner, toOwner);
        if (excess > 0) _pay(s.customer, excess);
        emit Released(subId, period, owner, toOwner, fee, st.held, excess);
    }

    function hold(uint256 subId, uint256 period, uint256 amount) external onlyRole(Roles.SYSTEM) {
        Settlement storage st = _settlements[subId][period];
        if (st.released) revert AlreadyReleased(subId, period);
        BillingEngine.Charge memory c = billing.chargeOf(subId, period);
        if (c.closedAt == 0) revert PeriodNotBilled(subId, period);
        if (st.held + amount > c.amount) revert HoldTooLarge(amount, c.amount - st.held);
        st.held += amount;
        emit AmountHeld(subId, period, amount, st.held);
    }

    function resolveHold(uint256 subId, uint256 period, uint256 amount, uint256 refund)
        external
        nonReentrant
        onlyRole(Roles.SYSTEM)
    {
        Settlement storage st = _settlements[subId][period];
        st.held -= amount;
        uint256 toOwner;
        if (st.released) {
            if (refund > amount) refund = amount;
            Subscription memory s = subs.getSubscription(subId);
            uint256 rest = amount - refund;
            uint256 feeShort = s.terms.platformFee > st.toPlatform ? s.terms.platformFee - st.toPlatform : 0;
            uint256 toPlatform = rest < feeShort ? rest : feeShort;
            toOwner = rest - toPlatform;
            st.refunded += refund;
            st.toOwner += toOwner;
            st.toPlatform += toPlatform;
            if (refund > 0) _pay(s.customer, refund);
            if (toPlatform > 0) _pay(platformTreasury, toPlatform);
            if (toOwner > 0) _pay(st.rentRecipient, toOwner);
        } else {
            refund = 0;
        }
        emit HoldResolved(subId, period, amount, refund, toOwner);
    }

    function _pay(address to, uint256 amount) private {
        IERC20(address(brs)).safeTransfer(to, amount);
    }

    function getSettlement(uint256 subId, uint256 period) external view returns (Settlement memory) {
        return _settlements[subId][period];
    }
}
