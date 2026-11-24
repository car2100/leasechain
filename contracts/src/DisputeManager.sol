// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";
import {SignedActions} from "./SignedActions.sol";
import {SubscriptionManager} from "./SubscriptionManager.sol";
import {AttestationRegistry} from "./AttestationRegistry.sol";
import {BillingEngine} from "./BillingEngine.sol";
import {SettlementVault} from "./SettlementVault.sol";
import {Attestation, Kind} from "./Types.sol";

contract DisputeManager is Permissioned, SignedActions {
    bytes32 public constant OPEN_TYPEHASH = keccak256(
        "OpenDispute(uint256 subId,uint256 period,uint256 attestationId,uint256 amount,bytes32 evidenceHash,uint256 nonce,uint256 deadline)"
    );

    enum Status {
        None,
        Open,
        Upheld,
        Corrected
    }

    struct Dispute {
        uint256 subId;
        uint256 period;
        uint256 attestationId;
        uint256 amount;
        bytes32 evidenceHash;
        address openedBy;
        Status status;
        uint256 oldCharge;
        uint256 newCharge;
        uint256 refunded;
        uint256 creditDue;
        address resolvedBy;
        bytes32 resolutionHash;
    }

    struct OpenInput {
        uint256 subId;
        uint256 period;
        uint256 attestationId;
        uint256 amount;
        bytes32 evidenceHash;
        uint256 nonce;
        uint256 deadline;
    }

    SubscriptionManager public immutable subs;
    AttestationRegistry public immutable attestations;
    BillingEngine public immutable billing;
    SettlementVault public immutable vault;

    uint256 public disputeCount;
    mapping(uint256 => Dispute) private _disputes;

    event DisputeOpened(
        uint256 indexed id,
        uint256 indexed subId,
        uint256 indexed period,
        uint256 attestationId,
        uint256 amount,
        address openedBy,
        bytes32 evidenceHash
    );
    event DisputeResolved(
        uint256 indexed id,
        Status outcome,
        uint256 oldCharge,
        uint256 newCharge,
        uint256 refunded,
        uint256 creditDue,
        address resolvedBy,
        bytes32 resolutionHash
    );

    error NotParty(uint256 subId, address account);
    error BadAttestation(uint256 attestationId);
    error InvalidOutcome();
    error NotOpen(uint256 id);
    error NoCorrection(uint256 attestationId);

    constructor(
        RoleRegistry registry_,
        SubscriptionManager subs_,
        AttestationRegistry attestations_,
        BillingEngine billing_,
        SettlementVault vault_
    ) Permissioned(registry_) {
        subs = subs_;
        attestations = attestations_;
        billing = billing_;
        vault = vault_;
    }

    function openDispute(OpenInput calldata d, address opener, bytes calldata sig)
        external
        onlyMember
        returns (uint256 id)
    {
        _useSignature(
            opener,
            keccak256(
                abi.encode(
                    OPEN_TYPEHASH, d.subId, d.period, d.attestationId, d.amount, d.evidenceHash, d.nonce, d.deadline
                )
            ),
            d.nonce,
            d.deadline,
            sig
        );
        if (!subs.isParty(d.subId, opener)) revert NotParty(d.subId, opener);
        if (d.attestationId != 0) {
            Attestation memory a = attestations.getAttestation(d.attestationId);
            bool boundsPeriod = a.period == d.period || a.period + 1 == d.period;
            if (a.subId != d.subId || !boundsPeriod || (a.kind != Kind.Odometer && a.kind != Kind.Delivery)) {
                revert BadAttestation(d.attestationId);
            }
        }
        vault.hold(d.subId, d.period, d.amount);
        subs.setDisputed(d.subId, true);

        id = ++disputeCount;
        Dispute storage x = _disputes[id];
        x.subId = d.subId;
        x.period = d.period;
        x.attestationId = d.attestationId;
        x.amount = d.amount;
        x.evidenceHash = d.evidenceHash;
        x.openedBy = opener;
        x.status = Status.Open;
        emit DisputeOpened(id, d.subId, d.period, d.attestationId, d.amount, opener, d.evidenceHash);
    }

    function resolve(uint256 id, Status outcome, bytes32 resolutionHash) external onlyRole(Roles.INSPECTOR) {
        Dispute storage x = _disputes[id];
        if (x.status != Status.Open) revert NotOpen(id);
        if (outcome != Status.Upheld && outcome != Status.Corrected) revert InvalidOutcome();

        uint256 refund;
        uint256 creditDue;
        uint256 current = billing.chargeOf(x.subId, x.period).amount;
        x.oldCharge = current;
        x.newCharge = current;
        if (outcome == Status.Corrected) {
            if (x.attestationId == 0 || attestations.getAttestation(x.attestationId).supersededBy == 0) {
                revert NoCorrection(x.attestationId);
            }
            (uint256 oldAmount, uint256 newAmount) = billing.recompute(x.subId, x.period);
            x.oldCharge = oldAmount;
            x.newCharge = newAmount;
            uint256 delta = newAmount < oldAmount ? oldAmount - newAmount : 0;
            refund = delta > x.amount ? x.amount : delta;
            if (delta > x.amount && vault.getSettlement(x.subId, x.period).released) creditDue = delta - x.amount;
        }
        vault.resolveHold(x.subId, x.period, x.amount, refund);
        subs.setDisputed(x.subId, false);

        x.status = outcome;
        x.refunded = refund;
        x.creditDue = creditDue;
        x.resolvedBy = msg.sender;
        x.resolutionHash = resolutionHash;
        emit DisputeResolved(id, outcome, x.oldCharge, x.newCharge, refund, creditDue, msg.sender, resolutionHash);
    }

    function getDispute(uint256 id) external view returns (Dispute memory) {
        return _disputes[id];
    }
}
