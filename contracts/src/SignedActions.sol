// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

abstract contract SignedActions is EIP712 {
    mapping(address => mapping(uint256 => bool)) public nonceUsed;

    error InvalidSigner(address expected, address recovered);
    error NonceAlreadyUsed(address signer, uint256 nonce);
    error SignatureExpired(uint256 deadline);

    constructor() EIP712("LeaseChain", "1") {}

    function _useSignature(address signer, bytes32 structHash, uint256 nonce, uint256 deadline, bytes calldata sig)
        internal
    {
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        if (nonceUsed[signer][nonce]) revert NonceAlreadyUsed(signer, nonce);
        address recovered = ECDSA.recover(_hashTypedDataV4(structHash), sig);
        if (recovered != signer) revert InvalidSigner(signer, recovered);
        nonceUsed[signer][nonce] = true;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
