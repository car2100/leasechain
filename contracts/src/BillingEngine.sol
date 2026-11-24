// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";
import {SubscriptionManager} from "./SubscriptionManager.sol";
import {AttestationRegistry} from "./AttestationRegistry.sol";
import {Subscription, SubState} from "./Types.sol";

contract BillingEngine is Permissioned {
    struct Charge {
        uint256 amount;
        uint256 base;
        uint256 excessKm;
        uint256 excessAmount;
        uint256 odoStart;
        uint256 odoEnd;
        uint256 startAttestationId;
        uint256 endAttestationId;
        uint256 termsVersion;
        uint256 closedAt;
        uint256 revision;
        bytes32 invoiceHash;
    }

    SubscriptionManager public immutable subs;
    AttestationRegistry public immutable attestations;

    mapping(uint256 => mapping(uint256 => Charge)) private _charges;
    mapping(uint256 => uint256) public lastClosedPeriod;

    event PeriodClosed(
        uint256 indexed subId,
        uint256 indexed period,
        uint256 amount,
        uint256 base,
        uint256 excessKm,
        uint256 excessAmount,
        uint256 odoStart,
        uint256 odoEnd,
        uint256 termsVersion
    );
    event ChargeRecomputed(
        uint256 indexed subId, uint256 indexed period, uint256 oldAmount, uint256 newAmount, uint256 revision
    );
    event InvoiceAnchored(uint256 indexed subId, uint256 indexed period, bytes32 invoiceHash, uint256 revision);

    error NotSubOperator(uint256 subId, address caller);
    error InvalidState(uint256 subId, SubState state);
    error PeriodOutOfOrder(uint256 expected, uint256 given);
    error MissingReading(uint256 subId, uint256 period);
    error PeriodNotClosed(uint256 subId, uint256 period);

    constructor(RoleRegistry registry_, SubscriptionManager subs_, AttestationRegistry attestations_)
        Permissioned(registry_)
    {
        subs = subs_;
        attestations = attestations_;
    }

    function closePeriod(uint256 subId, uint256 period) external returns (uint256 amount) {
        Subscription memory s = subs.getSubscription(subId);
        if (s.operator != msg.sender) revert NotSubOperator(subId, msg.sender);
        _checkRole(Roles.OPERATOR, msg.sender);
        if (s.state != SubState.Active && s.state != SubState.InDispute) revert InvalidState(subId, s.state);
        if (period != lastClosedPeriod[subId] + 1) revert PeriodOutOfOrder(lastClosedPeriod[subId] + 1, period);

        Charge storage c = _charges[subId][period];
        _compute(c, s, subId, period);
        c.termsVersion = s.version;
        c.closedAt = block.timestamp;
        lastClosedPeriod[subId] = period;
        emit PeriodClosed(subId, period, c.amount, c.base, c.excessKm, c.excessAmount, c.odoStart, c.odoEnd, s.version);
        return c.amount;
    }

    function anchorInvoice(uint256 subId, uint256 period, bytes32 invoiceHash) external {
        Subscription memory s = subs.getSubscription(subId);
        if (s.operator != msg.sender) revert NotSubOperator(subId, msg.sender);
        Charge storage c = _charges[subId][period];
        if (c.closedAt == 0) revert PeriodNotClosed(subId, period);
        c.invoiceHash = invoiceHash;
        emit InvoiceAnchored(subId, period, invoiceHash, c.revision);
    }

    function recompute(uint256 subId, uint256 period)
        external
        onlyRole(Roles.SYSTEM)
        returns (uint256 oldAmount, uint256 newAmount)
    {
        Charge storage c = _charges[subId][period];
        if (c.closedAt == 0) revert PeriodNotClosed(subId, period);
        Subscription memory s = subs.getSubscription(subId);
        oldAmount = c.amount;
        _compute(c, s, subId, period);
        newAmount = c.amount;
        c.revision += 1;
        c.invoiceHash = bytes32(0);
        emit ChargeRecomputed(subId, period, oldAmount, newAmount, c.revision);
    }

    function _compute(Charge storage c, Subscription memory s, uint256 subId, uint256 period) private {
        (uint256 startId, uint256 odoStart) = attestations.odometerAt(subId, period - 1);
        (uint256 endId, uint256 odoEnd) = attestations.odometerAt(subId, period);
        if (startId == 0) revert MissingReading(subId, period - 1);
        if (endId == 0) revert MissingReading(subId, period);
        uint256 driven = odoEnd - odoStart;
        uint256 excessKm = driven > s.terms.allowanceKm ? driven - s.terms.allowanceKm : 0;
        c.base = s.terms.monthlyFee;
        c.excessKm = excessKm;
        c.excessAmount = excessKm * s.terms.excessRate;
        c.amount = c.base + c.excessAmount;
        c.odoStart = odoStart;
        c.odoEnd = odoEnd;
        c.startAttestationId = startId;
        c.endAttestationId = endId;
    }

    function chargeOf(uint256 subId, uint256 period) external view returns (Charge memory) {
        return _charges[subId][period];
    }
}
