// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";
import {SignedActions} from "./SignedActions.sol";
import {SubscriptionManager} from "./SubscriptionManager.sol";
import {Kind, Attestation, Subscription, SubState} from "./Types.sol";

contract AttestationRegistry is Permissioned, SignedActions {
    bytes32 public constant ATTEST_TYPEHASH = keccak256(
        "Attest(uint256 subId,uint8 kind,uint256 period,uint256 value,bytes32 evidenceHash,uint256 supersedes,uint256 nonce,uint256 deadline)"
    );

    struct AttestInput {
        uint256 subId;
        Kind kind;
        uint256 period;
        uint256 value;
        bytes32 evidenceHash;
        uint256 supersedes;
        uint256 nonce;
        uint256 deadline;
    }

    SubscriptionManager public immutable subs;

    uint256 public attestationCount;
    mapping(uint256 => Attestation) private _att;
    mapping(uint256 => mapping(Kind => mapping(uint256 => uint256))) public effective;

    event Attested(
        uint256 indexed id,
        uint256 indexed subId,
        Kind indexed kind,
        uint256 period,
        uint256 value,
        address issuer,
        bytes32 evidenceHash
    );
    event Corrected(
        uint256 indexed oldId, uint256 indexed newId, uint256 indexed subId, uint256 oldValue, uint256 newValue
    );

    error UnknownSubscription(uint256 subId);
    error IssuerNotAuthorized(address issuer, Kind kind);
    error ConflictingAttestation(uint256 subId, Kind kind, uint256 period, uint256 existingId);
    error OdometerDecrease(uint256 previous, uint256 reported);
    error BadPeriod(Kind kind, uint256 period);
    error CannotCorrect(uint256 id);
    error SubscriptionNotRunning(uint256 subId, SubState state);

    constructor(RoleRegistry registry_, SubscriptionManager subs_) Permissioned(registry_) {
        subs = subs_;
    }

    function attest(AttestInput calldata a, address issuer, bytes calldata sig)
        external
        onlyMember
        returns (uint256 id)
    {
        _useSignature(
            issuer,
            keccak256(
                abi.encode(
                    ATTEST_TYPEHASH,
                    a.subId,
                    uint8(a.kind),
                    a.period,
                    a.value,
                    a.evidenceHash,
                    a.supersedes,
                    a.nonce,
                    a.deadline
                )
            ),
            a.nonce,
            a.deadline,
            sig
        );

        Subscription memory s = subs.getSubscription(a.subId);
        if (s.state == SubState.None) revert UnknownSubscription(a.subId);

        if (a.supersedes == 0) {
            _checkIssuer(issuer, a.kind);
            _checkNewFact(a, s);
        } else {
            _checkCorrection(a, issuer);
        }

        id = ++attestationCount;
        _att[id] = Attestation({
            subId: a.subId,
            kind: a.kind,
            period: a.period,
            value: a.value,
            evidenceHash: a.evidenceHash,
            issuer: issuer,
            timestamp: uint64(block.timestamp),
            supersedes: a.supersedes,
            supersededBy: 0
        });
        effective[a.subId][a.kind][a.period] = id;
        emit Attested(id, a.subId, a.kind, a.period, a.value, issuer, a.evidenceHash);

        if (a.supersedes != 0) {
            Attestation storage old = _att[a.supersedes];
            old.supersededBy = id;
            emit Corrected(a.supersedes, id, a.subId, old.value, a.value);
        }
    }

    function _checkIssuer(address issuer, Kind kind) private view {
        bool ok;
        if (kind == Kind.Delivery || kind == Kind.Return) {
            ok = registry.hasRole(Roles.INSPECTOR, issuer);
        } else if (kind == Kind.Odometer) {
            ok = registry.hasRole(Roles.TELEMATICS, issuer) || registry.hasRole(Roles.INSPECTOR, issuer);
        } else if (kind == Kind.Maintenance) {
            ok = registry.hasRole(Roles.WORKSHOP, issuer);
        } else if (kind == Kind.Claim) {
            ok = registry.hasRole(Roles.INSURER, issuer);
        }
        if (!ok) revert IssuerNotAuthorized(issuer, kind);
    }

    function _checkNewFact(AttestInput calldata a, Subscription memory s) private view {
        if (a.kind == Kind.Delivery) {
            if (a.period != 0) revert BadPeriod(a.kind, a.period);
            if (s.state != SubState.Offered && s.state != SubState.Accepted) {
                revert SubscriptionNotRunning(a.subId, s.state);
            }
        } else {
            if (s.state != SubState.Active && s.state != SubState.InDispute) {
                revert SubscriptionNotRunning(a.subId, s.state);
            }
        }
        if (a.kind == Kind.Odometer || a.kind == Kind.Return) {
            if (a.kind == Kind.Odometer && a.period == 0) revert BadPeriod(a.kind, a.period);
            uint256 prev = _previousOdometer(a.subId, a.kind == Kind.Return ? _lastPeriodPlusOne(a.subId) : a.period);
            if (a.value < prev) revert OdometerDecrease(prev, a.value);
        }
        uint256 existing = effective[a.subId][a.kind][a.period];
        if (existing != 0 && (a.kind == Kind.Delivery || a.kind == Kind.Odometer || a.kind == Kind.Return)) {
            revert ConflictingAttestation(a.subId, a.kind, a.period, existing);
        }
    }

    function _checkCorrection(AttestInput calldata a, address issuer) private view {
        Attestation storage old = _att[a.supersedes];
        if (old.issuer == address(0) || old.supersededBy != 0) revert CannotCorrect(a.supersedes);
        if (old.subId != a.subId || old.kind != a.kind || old.period != a.period) revert CannotCorrect(a.supersedes);
        bool original = issuer == old.issuer;
        if (original) _checkIssuer(issuer, a.kind);
        else if (!registry.hasRole(Roles.INSPECTOR, issuer)) revert IssuerNotAuthorized(issuer, a.kind);
        if (a.kind == Kind.Odometer) {
            uint256 prev = _previousOdometer(a.subId, a.period);
            if (a.value < prev) revert OdometerDecrease(prev, a.value);
            uint256 nextId = effective[a.subId][Kind.Odometer][a.period + 1];
            if (nextId != 0 && a.value > _att[nextId].value) revert OdometerDecrease(a.value, _att[nextId].value);
        }
    }

    function _previousOdometer(uint256 subId, uint256 period) private view returns (uint256) {
        for (uint256 p = period; p > 1; --p) {
            uint256 id = effective[subId][Kind.Odometer][p - 1];
            if (id != 0) return _att[id].value;
        }
        uint256 d = effective[subId][Kind.Delivery][0];
        return d == 0 ? 0 : _att[d].value;
    }

    function _lastPeriodPlusOne(uint256 subId) private view returns (uint256 p) {
        p = 1;
        while (effective[subId][Kind.Odometer][p] != 0) ++p;
    }

    function getAttestation(uint256 id) external view returns (Attestation memory) {
        return _att[id];
    }

    function odometerAt(uint256 subId, uint256 period) external view returns (uint256 id, uint256 value) {
        id = period == 0 ? effective[subId][Kind.Delivery][0] : effective[subId][Kind.Odometer][period];
        value = id == 0 ? 0 : _att[id].value;
    }
}
