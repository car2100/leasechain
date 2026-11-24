// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {RoleRegistry, Permissioned, Roles} from "./RoleRegistry.sol";

interface IBRSReceiver {
    function onBRSMinted(bytes32 pixRef, uint256 amount, bytes calldata data) external;
}

contract TestBRS is ERC20, Permissioned {
    mapping(bytes32 => bool) public pixMinted;

    event MintedForPix(bytes32 indexed pixRef, address indexed to, uint256 amount);
    event RedemptionRequested(address indexed holder, uint256 amount, bytes32 indexed payoutRef);

    error DuplicatePix(bytes32 pixRef);
    error HolderNotRegistered(address account);

    constructor(RoleRegistry registry_) ERC20("Test BRS (Nora lab mock)", "tBRS") Permissioned(registry_) {}

    function decimals() public pure override returns (uint8) {
        return 2;
    }

    function mintForPix(address to, uint256 amount, bytes32 pixRef, bytes calldata data)
        external
        onlyRole(Roles.TOKEN_ISSUER)
    {
        if (pixMinted[pixRef]) revert DuplicatePix(pixRef);
        pixMinted[pixRef] = true;
        _mint(to, amount);
        emit MintedForPix(pixRef, to, amount);
        if (to.code.length > 0) IBRSReceiver(to).onBRSMinted(pixRef, amount, data);
    }

    function redeem(uint256 amount, bytes32 payoutRef) external {
        _burn(msg.sender, amount);
        emit RedemptionRequested(msg.sender, amount, payoutRef);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (to != address(0) && !registry.isMember(to)) revert HolderNotRegistered(to);
        if (from != address(0) && to != address(0) && !registry.isMember(from)) revert HolderNotRegistered(from);
        super._update(from, to, value);
    }
}
