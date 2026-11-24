// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

library Roles {
    bytes32 internal constant GOVERNOR = keccak256("GOVERNOR");
    bytes32 internal constant OPERATOR = keccak256("OPERATOR");
    bytes32 internal constant SUBSCRIBER = keccak256("SUBSCRIBER");
    bytes32 internal constant INSPECTOR = keccak256("INSPECTOR");
    bytes32 internal constant TELEMATICS = keccak256("TELEMATICS");
    bytes32 internal constant WORKSHOP = keccak256("WORKSHOP");
    bytes32 internal constant INSURER = keccak256("INSURER");
    bytes32 internal constant TOKEN_ISSUER = keccak256("TOKEN_ISSUER");
    bytes32 internal constant FINANCIER = keccak256("FINANCIER");
    bytes32 internal constant AUDITOR = keccak256("AUDITOR");
    bytes32 internal constant PLATFORM = keccak256("PLATFORM");
    bytes32 internal constant RELAYER = keccak256("RELAYER");
    bytes32 internal constant SYSTEM = keccak256("SYSTEM");
}

contract RoleRegistry {
    mapping(address => bytes32) public orgOf;
    mapping(bytes32 => string) public orgName;
    mapping(address => mapping(bytes32 => bool)) private _roles;

    event MemberRegistered(address indexed account, bytes32 indexed org, string name);
    event RoleGranted(bytes32 indexed role, address indexed account, address indexed by);
    event RoleRevoked(bytes32 indexed role, address indexed account, address indexed by);

    error NotGovernor(address caller);
    error UnknownMember(address account);

    modifier onlyGovernor() {
        if (!_roles[msg.sender][Roles.GOVERNOR]) revert NotGovernor(msg.sender);
        _;
    }

    constructor(address governor, bytes32 org, string memory name) {
        _register(governor, org, name);
        _grant(Roles.GOVERNOR, governor);
    }

    function registerMember(address account, bytes32 org, string calldata name, bytes32[] calldata roles)
        external
        onlyGovernor
    {
        _register(account, org, name);
        for (uint256 i; i < roles.length; ++i) {
            _grant(roles[i], account);
        }
    }

    function grantRole(bytes32 role, address account) external onlyGovernor {
        if (orgOf[account] == bytes32(0)) revert UnknownMember(account);
        _grant(role, account);
    }

    function revokeRole(bytes32 role, address account) external onlyGovernor {
        if (_roles[account][role]) {
            _roles[account][role] = false;
            emit RoleRevoked(role, account, msg.sender);
        }
    }

    function hasRole(bytes32 role, address account) external view returns (bool) {
        return _roles[account][role];
    }

    function isMember(address account) external view returns (bool) {
        return orgOf[account] != bytes32(0);
    }

    function _register(address account, bytes32 org, string memory name) private {
        orgOf[account] = org;
        orgName[org] = name;
        emit MemberRegistered(account, org, name);
    }

    function _grant(bytes32 role, address account) private {
        if (!_roles[account][role]) {
            _roles[account][role] = true;
            emit RoleGranted(role, account, msg.sender);
        }
    }
}

abstract contract Permissioned {
    RoleRegistry public immutable registry;

    error Unauthorized(address account, bytes32 role);
    error NotMember(address account);

    constructor(RoleRegistry registry_) {
        registry = registry_;
    }

    modifier onlyRole(bytes32 role) {
        _checkRole(role, msg.sender);
        _;
    }

    modifier onlyMember() {
        if (!registry.isMember(msg.sender)) revert NotMember(msg.sender);
        _;
    }

    function _checkRole(bytes32 role, address account) internal view {
        if (!registry.hasRole(role, account)) revert Unauthorized(account, role);
    }
}
