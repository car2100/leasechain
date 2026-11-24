// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

struct Terms {
    uint256 monthlyFee;
    uint256 allowanceKm;
    uint256 excessRate;
    uint256 termMonths;
    uint256 disputeWindow;
    uint256 platformFee;
}

enum SubState {
    None,
    Offered,
    Accepted,
    Active,
    InDispute,
    Ended
}

enum Kind {
    None,
    Delivery,
    Odometer,
    Maintenance,
    Claim,
    Return
}

struct Attestation {
    uint256 subId;
    Kind kind;
    uint256 period;
    uint256 value;
    bytes32 evidenceHash;
    address issuer;
    uint64 timestamp;
    uint256 supersedes;
    uint256 supersededBy;
}

struct Subscription {
    address operator;
    address customer;
    uint256 planId;
    bytes32 vehicleRef;
    bytes32 contractHash;
    Terms terms;
    SubState state;
    uint256 version;
    uint256 startOdometer;
    uint256 activatedAt;
    uint256 openDisputes;
}
