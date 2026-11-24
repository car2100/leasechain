// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";
import {Terms} from "./Types.sol";

contract PlanRegistry is Permissioned {
    struct Plan {
        address operator;
        Terms terms;
        bool active;
    }

    uint256 public planCount;
    mapping(uint256 => Plan) private _plans;

    event PlanPublished(uint256 indexed planId, address indexed operator, Terms terms);
    event PlanRetired(uint256 indexed planId);

    error NotPlanOperator(uint256 planId, address caller);
    error InvalidTerms();

    constructor(RoleRegistry registry_) Permissioned(registry_) {}

    function publishPlan(Terms calldata terms) external onlyRole(Roles.OPERATOR) returns (uint256 planId) {
        if (terms.monthlyFee == 0 || terms.termMonths == 0 || terms.platformFee > terms.monthlyFee) {
            revert InvalidTerms();
        }
        planId = ++planCount;
        _plans[planId] = Plan(msg.sender, terms, true);
        emit PlanPublished(planId, msg.sender, terms);
    }

    function retirePlan(uint256 planId) external {
        if (_plans[planId].operator != msg.sender) revert NotPlanOperator(planId, msg.sender);
        _plans[planId].active = false;
        emit PlanRetired(planId);
    }

    function getPlan(uint256 planId) external view returns (Plan memory) {
        return _plans[planId];
    }
}
