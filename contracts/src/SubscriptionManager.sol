// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";
import {SignedActions} from "./SignedActions.sol";
import {PlanRegistry} from "./PlanRegistry.sol";
import {Terms, SubState, Kind, Attestation, Subscription} from "./Types.sol";

interface IAttestationView {
    function getAttestation(uint256 id) external view returns (Attestation memory);
}

contract SubscriptionManager is Permissioned, SignedActions {
    bytes32 public constant ACCEPT_TYPEHASH =
        keccak256("Accept(uint256 subId,bytes32 termsHash,uint256 nonce,uint256 deadline)");
    bytes32 public constant AMEND_TYPEHASH =
        keccak256("Amend(uint256 subId,bytes32 newTermsHash,uint256 expectedVersion,uint256 nonce,uint256 deadline)");

    PlanRegistry public immutable plans;
    IAttestationView public attestations;

    uint256 public subCount;
    mapping(uint256 => Subscription) private _subs;

    event OfferCreated(
        uint256 indexed subId,
        address indexed operator,
        address indexed customer,
        uint256 planId,
        bytes32 vehicleRef,
        bytes32 contractHash,
        bytes32 termsHash
    );
    event OfferAccepted(uint256 indexed subId, address indexed customer, bytes32 termsHash, address relayer);
    event Activated(uint256 indexed subId, uint256 startOdometer, uint256 deliveryAttestationId);
    event Amended(
        uint256 indexed subId, uint256 newVersion, bytes32 oldTermsHash, bytes32 newTermsHash, Terms newTerms
    );
    event DisputeStateChanged(uint256 indexed subId, uint256 openDisputes, SubState state);
    event Ended(uint256 indexed subId, uint256 returnAttestationId, uint256 finalOdometer);

    error AlreadyWired();
    error PlanInactive(uint256 planId);
    error NotPlanOperator(uint256 planId, address caller);
    error NotSubscriber(address customer);
    error InvalidState(uint256 subId, SubState current);
    error TermsMismatch(bytes32 current, bytes32 signed);
    error StaleVersion(uint256 current, uint256 expected);
    error NotSubOperator(uint256 subId, address caller);
    error BadAttestation(uint256 attestationId);

    constructor(RoleRegistry registry_, PlanRegistry plans_) Permissioned(registry_) {
        plans = plans_;
    }

    function wire(IAttestationView attestations_) external onlyRole(Roles.GOVERNOR) {
        if (address(attestations) != address(0)) revert AlreadyWired();
        attestations = attestations_;
    }

    function createOffer(uint256 planId, address customer, bytes32 vehicleRef, bytes32 contractHash)
        external
        onlyRole(Roles.OPERATOR)
        returns (uint256 subId)
    {
        PlanRegistry.Plan memory plan = plans.getPlan(planId);
        if (!plan.active) revert PlanInactive(planId);
        if (plan.operator != msg.sender) revert NotPlanOperator(planId, msg.sender);
        if (!registry.hasRole(Roles.SUBSCRIBER, customer)) revert NotSubscriber(customer);

        subId = ++subCount;
        Subscription storage s = _subs[subId];
        s.operator = msg.sender;
        s.customer = customer;
        s.planId = planId;
        s.vehicleRef = vehicleRef;
        s.contractHash = contractHash;
        s.terms = plan.terms;
        s.state = SubState.Offered;
        s.version = 1;
        emit OfferCreated(subId, msg.sender, customer, planId, vehicleRef, contractHash, termsHashOf(subId));
    }

    function accept(uint256 subId, bytes32 signedTermsHash, uint256 nonce, uint256 deadline, bytes calldata sig)
        external
        onlyMember
    {
        Subscription storage s = _subs[subId];
        if (s.state != SubState.Offered) revert InvalidState(subId, s.state);
        bytes32 current = termsHashOf(subId);
        if (current != signedTermsHash) revert TermsMismatch(current, signedTermsHash);
        _useSignature(
            s.customer,
            keccak256(abi.encode(ACCEPT_TYPEHASH, subId, signedTermsHash, nonce, deadline)),
            nonce,
            deadline,
            sig
        );
        _checkRole(Roles.SUBSCRIBER, s.customer);
        s.state = SubState.Accepted;
        emit OfferAccepted(subId, s.customer, signedTermsHash, msg.sender);
    }

    function activate(uint256 subId, uint256 deliveryAttestationId) external {
        Subscription storage s = _subs[subId];
        if (s.operator != msg.sender) revert NotSubOperator(subId, msg.sender);
        _checkRole(Roles.OPERATOR, msg.sender);
        if (s.state != SubState.Accepted) revert InvalidState(subId, s.state);
        Attestation memory a = attestations.getAttestation(deliveryAttestationId);
        if (a.subId != subId || a.kind != Kind.Delivery || a.supersededBy != 0) {
            revert BadAttestation(deliveryAttestationId);
        }
        s.state = SubState.Active;
        s.startOdometer = a.value;
        s.activatedAt = block.timestamp;
        emit Activated(subId, a.value, deliveryAttestationId);
    }

    function amend(
        uint256 subId,
        Terms calldata newTerms,
        bytes32 amendmentDocHash,
        uint256 expectedVersion,
        uint256 deadline,
        uint256 operatorNonce,
        bytes calldata operatorSig,
        uint256 customerNonce,
        bytes calldata customerSig
    ) external onlyMember {
        Subscription storage s = _subs[subId];
        if (s.state != SubState.Active) revert InvalidState(subId, s.state);
        if (s.version != expectedVersion) revert StaleVersion(s.version, expectedVersion);
        bytes32 newHash = previewTermsHash(subId, newTerms, amendmentDocHash);
        _useSignature(
            s.operator,
            keccak256(abi.encode(AMEND_TYPEHASH, subId, newHash, expectedVersion, operatorNonce, deadline)),
            operatorNonce,
            deadline,
            operatorSig
        );
        _useSignature(
            s.customer,
            keccak256(abi.encode(AMEND_TYPEHASH, subId, newHash, expectedVersion, customerNonce, deadline)),
            customerNonce,
            deadline,
            customerSig
        );
        bytes32 oldHash = termsHashOf(subId);
        s.terms = newTerms;
        s.contractHash = amendmentDocHash;
        s.version = expectedVersion + 1;
        emit Amended(subId, s.version, oldHash, newHash, newTerms);
    }

    function end(uint256 subId, uint256 returnAttestationId) external {
        Subscription storage s = _subs[subId];
        if (s.operator != msg.sender) revert NotSubOperator(subId, msg.sender);
        if (s.state != SubState.Active) revert InvalidState(subId, s.state);
        Attestation memory a = attestations.getAttestation(returnAttestationId);
        if (a.subId != subId || a.kind != Kind.Return || a.supersededBy != 0) {
            revert BadAttestation(returnAttestationId);
        }
        s.state = SubState.Ended;
        emit Ended(subId, returnAttestationId, a.value);
    }

    function setDisputed(uint256 subId, bool opened) external onlyRole(Roles.SYSTEM) {
        Subscription storage s = _subs[subId];
        if (opened) {
            if (s.state != SubState.Active && s.state != SubState.InDispute) revert InvalidState(subId, s.state);
            s.openDisputes += 1;
            s.state = SubState.InDispute;
        } else {
            s.openDisputes -= 1;
            if (s.openDisputes == 0 && s.state == SubState.InDispute) s.state = SubState.Active;
        }
        emit DisputeStateChanged(subId, s.openDisputes, s.state);
    }

    function getSubscription(uint256 subId) external view returns (Subscription memory) {
        return _subs[subId];
    }

    function termsHashOf(uint256 subId) public view returns (bytes32) {
        Subscription storage s = _subs[subId];
        return keccak256(abi.encode(subId, s.operator, s.customer, s.vehicleRef, s.contractHash, s.terms));
    }

    function previewTermsHash(uint256 subId, Terms calldata terms, bytes32 docHash) public view returns (bytes32) {
        Subscription storage s = _subs[subId];
        return keccak256(abi.encode(subId, s.operator, s.customer, s.vehicleRef, docHash, terms));
    }

    function isParty(uint256 subId, address account) external view returns (bool) {
        return _subs[subId].operator == account || _subs[subId].customer == account;
    }
}
