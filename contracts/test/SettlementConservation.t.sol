// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {LeaseChainBase} from "./LeaseChainBase.sol";
import {SettlementVault} from "../src/SettlementVault.sol";
import {BillingEngine} from "../src/BillingEngine.sol";
import {DisputeManager} from "../src/DisputeManager.sol";
import {Kind} from "../src/Types.sol";

contract SettlementConservationTest is LeaseChainBase {
    function testFuzz_ValueIsConserved(
        uint16 driven,
        uint16 correctedDriven,
        uint32 extraPaid,
        uint32 disputeSeed,
        bool assignToFund,
        bool disputeIt,
        bool correctIt,
        bool releaseFirst
    ) public {
        uint256 subId = _activeSubscription();
        if (assignToFund) {
            vm.prank(operator);
            uint256 id = recv.assign(subId, 1, 24, fund);
            uint256 n = _nonce();
            uint256 dl = block.timestamp + 1 hours;
            bytes memory sig = _sign(customerKey, address(recv), keccak256(abi.encode(recv.ACK_TYPEHASH(), id, n, dl)));
            vm.prank(gateway);
            recv.acknowledge(id, n, dl, sig);
            vm.prank(fund);
            recv.accept(id);
        }
        uint256 reading = _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 10_000 + uint256(driven), 0);
        uint256 charge = _closeAndInvoice(subId, 1);
        uint256 paid = charge + uint256(extraPaid) % 500_000;
        _pix(subId, 1, charge, keccak256("pix-a"));
        if (paid > charge) _pix(subId, 1, paid - charge, keccak256("pix-b"));

        uint256 dId;
        if (disputeIt) {
            uint256 amount = 1 + uint256(disputeSeed) % charge;
            dId = _openDispute(subId, 1, reading, amount);
        }
        if (releaseFirst || !disputeIt) {
            vm.warp(block.timestamp + WINDOW);
            vm.prank(operator);
            vault.release(subId, 1);
        }
        if (disputeIt) {
            if (correctIt) {
                uint256 corrected = 10_000 + (uint256(correctedDriven) % (uint256(driven) + 1));
                _attest(inspectorKey, inspector, subId, Kind.Odometer, 1, corrected, reading);
            }
            vm.prank(inspector);
            disputes.resolve(
                dId, correctIt ? DisputeManager.Status.Corrected : DisputeManager.Status.Upheld, bytes32(0)
            );
            if (!releaseFirst) {
                vm.prank(operator);
                billing.anchorInvoice(subId, 1, keccak256("corrected-invoice"));
                vm.warp(block.timestamp + WINDOW);
                vm.prank(operator);
                vault.release(subId, 1);
            }
        }

        SettlementVault.Settlement memory st = vault.getSettlement(subId, 1);
        BillingEngine.Charge memory c = billing.chargeOf(subId, 1);
        address owner = assignToFund ? fund : operator;
        assertEq(st.paid, paid);
        assertEq(st.toOwner + st.toPlatform + st.refunded + st.held, paid);
        assertEq(brs.totalSupply(), paid);
        assertEq(
            brs.balanceOf(owner) + brs.balanceOf(treasury) + brs.balanceOf(customer) + brs.balanceOf(address(vault)),
            paid
        );
        assertEq(brs.balanceOf(address(vault)), st.held);
        assertEq(st.held, 0);
        uint256 creditDue = disputeIt ? disputes.getDispute(dId).creditDue : 0;
        assertEq(st.toOwner + st.toPlatform, c.amount + creditDue);
        if (creditDue > 0) assertTrue(releaseFirst && correctIt);
        if (creditDue == 0) assertEq(st.toPlatform, PLATFORM_FEE);
        else assertLe(st.toPlatform, PLATFORM_FEE);
    }
}
