// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";
import {SignedActions} from "./SignedActions.sol";
import {SubscriptionManager} from "./SubscriptionManager.sol";
import {Subscription, SubState} from "./Types.sol";

contract ReceivablesRegistry is Permissioned, SignedActions {
    bytes32 public constant ACK_TYPEHASH =
        keccak256("Acknowledge(uint256 assignmentId,uint256 nonce,uint256 deadline)");

    enum Status {
        None,
        Proposed,
        Acknowledged,
        Active,
        Cancelled
    }

    struct Assignment {
        uint256 subId;
        uint256 fromPeriod;
        uint256 toPeriod;
        address operator;
        address fund;
        Status status;
    }

    SubscriptionManager public immutable subs;

    uint256 public assignmentCount;
    mapping(uint256 => Assignment) private _assignments;
    mapping(uint256 => mapping(uint256 => uint256)) public reservedBy;

    event AssignmentProposed(
        uint256 indexed id, uint256 indexed subId, address indexed fund, uint256 fromPeriod, uint256 toPeriod
    );
    event AssignmentAcknowledged(uint256 indexed id, address indexed customer, address relayer);
    event AssignmentAccepted(uint256 indexed id, address indexed fund);
    event AssignmentCancelled(uint256 indexed id);

    error NotSubOperator(uint256 subId, address caller);
    error NotFinancier(address fund);
    error BadRange(uint256 fromPeriod, uint256 toPeriod);
    error AlreadyAssigned(uint256 subId, uint256 period, uint256 assignmentId);
    error InvalidStatus(uint256 id, Status status);
    error NotFund(uint256 id, address caller);
    error InvalidState(uint256 subId, SubState state);

    constructor(RoleRegistry registry_, SubscriptionManager subs_) Permissioned(registry_) {
        subs = subs_;
    }

    function assign(uint256 subId, uint256 fromPeriod, uint256 toPeriod, address fund) external returns (uint256 id) {
        Subscription memory s = subs.getSubscription(subId);
        if (s.operator != msg.sender) revert NotSubOperator(subId, msg.sender);
        _checkRole(Roles.OPERATOR, msg.sender);
        if (s.state != SubState.Active && s.state != SubState.InDispute) revert InvalidState(subId, s.state);
        if (!registry.hasRole(Roles.FINANCIER, fund)) revert NotFinancier(fund);
        if (fromPeriod == 0 || toPeriod < fromPeriod || toPeriod > s.terms.termMonths) {
            revert BadRange(fromPeriod, toPeriod);
        }
        id = ++assignmentCount;
        for (uint256 p = fromPeriod; p <= toPeriod; ++p) {
            uint256 existing = reservedBy[subId][p];
            if (existing != 0) revert AlreadyAssigned(subId, p, existing);
            reservedBy[subId][p] = id;
        }
        _assignments[id] = Assignment(subId, fromPeriod, toPeriod, msg.sender, fund, Status.Proposed);
        emit AssignmentProposed(id, subId, fund, fromPeriod, toPeriod);
    }

    function acknowledge(uint256 id, uint256 nonce, uint256 deadline, bytes calldata sig) external onlyMember {
        Assignment storage a = _assignments[id];
        if (a.status != Status.Proposed) revert InvalidStatus(id, a.status);
        address customer = subs.getSubscription(a.subId).customer;
        _useSignature(customer, keccak256(abi.encode(ACK_TYPEHASH, id, nonce, deadline)), nonce, deadline, sig);
        a.status = Status.Acknowledged;
        emit AssignmentAcknowledged(id, customer, msg.sender);
    }

    function accept(uint256 id) external {
        Assignment storage a = _assignments[id];
        if (a.fund != msg.sender) revert NotFund(id, msg.sender);
        _checkRole(Roles.FINANCIER, msg.sender);
        if (a.status != Status.Acknowledged) revert InvalidStatus(id, a.status);
        a.status = Status.Active;
        emit AssignmentAccepted(id, msg.sender);
    }

    function cancel(uint256 id) external {
        Assignment storage a = _assignments[id];
        if (a.operator != msg.sender) revert NotSubOperator(a.subId, msg.sender);
        if (a.status != Status.Proposed && a.status != Status.Acknowledged) revert InvalidStatus(id, a.status);
        a.status = Status.Cancelled;
        for (uint256 p = a.fromPeriod; p <= a.toPeriod; ++p) {
            delete reservedBy[a.subId][p];
        }
        emit AssignmentCancelled(id);
    }

    function ownerOf(uint256 subId, uint256 period) external view returns (address) {
        uint256 id = reservedBy[subId][period];
        if (id != 0 && _assignments[id].status == Status.Active) return _assignments[id].fund;
        return subs.getSubscription(subId).operator;
    }

    function getAssignment(uint256 id) external view returns (Assignment memory) {
        return _assignments[id];
    }
}
