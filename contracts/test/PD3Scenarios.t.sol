// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {LeaseChainBase} from "./LeaseChainBase.sol";
import {Roles, Permissioned, RoleRegistry} from "../src/RoleRegistry.sol";
import {SignedActions} from "../src/SignedActions.sol";
import {SubscriptionManager} from "../src/SubscriptionManager.sol";
import {AttestationRegistry} from "../src/AttestationRegistry.sol";
import {BillingEngine} from "../src/BillingEngine.sol";
import {ReceivablesRegistry} from "../src/ReceivablesRegistry.sol";
import {SettlementVault} from "../src/SettlementVault.sol";
import {DisputeManager} from "../src/DisputeManager.sol";
import {TestBRS} from "../src/TestBRS.sol";
import {Terms, Kind, SubState, Subscription} from "../src/Types.sol";

contract PD3ScenariosTest is LeaseChainBase {
    function test_MultiPartyActivation() public {
        uint256 subId = _offer();
        assertEq(uint8(subs.getSubscription(subId).state), uint8(SubState.Offered));

        _accept(subId);
        assertEq(uint8(subs.getSubscription(subId).state), uint8(SubState.Accepted));

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SubscriptionManager.BadAttestation.selector, 0));
        subs.activate(subId, 0);

        uint256 d = _attest(inspectorKey, inspector, subId, Kind.Delivery, 0, 10_000, 0);
        vm.prank(operator);
        subs.activate(subId, d);

        Subscription memory s = subs.getSubscription(subId);
        assertEq(uint8(s.state), uint8(SubState.Active));
        assertEq(s.startOdometer, 10_000);
        assertTrue(reg.orgOf(operator) != reg.orgOf(customer));
        assertTrue(reg.orgOf(customer) != reg.orgOf(inspector));
    }

    function test_Unauthorized_GatewayCannotSignForCustomer() public {
        uint256 subId = _offer();
        bytes32 th = subs.termsHashOf(subId);
        uint256 dl = block.timestamp + 1 hours;
        bytes memory forged =
            _sign(operatorKey, address(subs), keccak256(abi.encode(subs.ACCEPT_TYPEHASH(), subId, th, 7, dl)));
        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(SignedActions.InvalidSigner.selector, customer, operator));
        subs.accept(subId, th, 7, dl, forged);
    }

    function test_Unauthorized_AcceptOfDifferentTerms() public {
        uint256 subId = _offer();
        bytes32 signedOther = keccak256("terms the customer saw in a stale PDF");
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig =
            _sign(customerKey, address(subs), keccak256(abi.encode(subs.ACCEPT_TYPEHASH(), subId, signedOther, 1, dl)));
        bytes32 current = subs.termsHashOf(subId);
        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(SubscriptionManager.TermsMismatch.selector, current, signedOther));
        subs.accept(subId, signedOther, 1, dl, sig);
    }

    function test_Unauthorized_WorkshopCannotReportOdometer() public {
        uint256 subId = _activeSubscription();
        AttestationRegistry.AttestInput memory a = _attestInput(subId, Kind.Odometer, 1, 11_000, 0);
        bytes memory sig = _attestSig(workshopKey, a);
        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(AttestationRegistry.IssuerNotAuthorized.selector, workshop, Kind.Odometer)
        );
        att.attest(a, workshop, sig);
    }

    function test_Unauthorized_RevokedTelematicsKey() public {
        uint256 subId = _activeSubscription();
        vm.prank(governor);
        reg.revokeRole(Roles.TELEMATICS, telematics);
        AttestationRegistry.AttestInput memory a = _attestInput(subId, Kind.Odometer, 1, 11_000, 0);
        bytes memory sig = _attestSig(telematicsKey, a);
        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(AttestationRegistry.IssuerNotAuthorized.selector, telematics, Kind.Odometer)
        );
        att.attest(a, telematics, sig);
    }

    function test_Unauthorized_UnregisteredSubmitter() public {
        uint256 subId = _activeSubscription();
        AttestationRegistry.AttestInput memory a = _attestInput(subId, Kind.Odometer, 1, 11_000, 0);
        bytes memory sig = _attestSig(telematicsKey, a);
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(Permissioned.NotMember.selector, outsider));
        att.attest(a, telematics, sig);
    }

    function test_Unauthorized_ReplayedSignature() public {
        uint256 subId = _activeSubscription();
        AttestationRegistry.AttestInput memory a = _attestInput(subId, Kind.Odometer, 1, 11_000, 0);
        bytes memory sig = _attestSig(telematicsKey, a);
        vm.prank(gateway);
        att.attest(a, telematics, sig);
        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(SignedActions.NonceAlreadyUsed.selector, telematics, a.nonce));
        att.attest(a, telematics, sig);
    }

    function test_Unauthorized_AmendmentWithOnlyOperatorSignature() public {
        uint256 subId = _activeSubscription();
        Terms memory t = _terms();
        t.monthlyFee = 2_400_00;
        bytes32 doc = keccak256("amendment-1.pdf");
        uint256 dl = block.timestamp + 1 hours;
        (uint256 on, bytes memory os,,) = _amendSigs(subId, t, doc, 1, dl);
        bytes32 nh = subs.previewTermsHash(subId, t, doc);
        bytes memory fake =
            _sign(operatorKey, address(subs), keccak256(abi.encode(subs.AMEND_TYPEHASH(), subId, nh, 1, 999, dl)));
        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(SignedActions.InvalidSigner.selector, customer, operator));
        subs.amend(subId, t, doc, 1, dl, on, os, 999, fake);
    }

    function test_Unauthorized_DoubleAssignmentOfReceivables() public {
        uint256 subId = _activeSubscription();
        vm.prank(operator);
        uint256 id = recv.assign(subId, 1, 24, fund);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(ReceivablesRegistry.AlreadyAssigned.selector, subId, 6, id));
        recv.assign(subId, 6, 12, fundB);
    }

    function test_Unauthorized_OnlyIssuerMints() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Permissioned.Unauthorized.selector, operator, Roles.TOKEN_ISSUER));
        brs.mintForPix(operator, 1_000_00, keccak256("fake-pix"), "");
    }

    function test_Unauthorized_TokenOnlyBetweenRegisteredOrgs() public {
        uint256 subId = _activeSubscription();
        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 11_000, 0);
        _closeAndInvoice(subId, 1);
        _pix(subId, 1, FEE, keccak256("pix-1"));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vault.release(subId, 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(TestBRS.HolderNotRegistered.selector, outsider));
        brs.transfer(outsider, 1_00);
    }

    function test_Conflicting_ConcurrentAmendmentsOnSameVersion() public {
        uint256 subId = _activeSubscription();
        uint256 dl = block.timestamp + 1 hours;
        Terms memory a = _terms();
        a.allowanceKm = 2_000;
        a.monthlyFee = 2_349_00;
        Terms memory b = _terms();
        b.monthlyFee = 2_050_00;
        bytes32 docA = keccak256("amendment-A.pdf");
        bytes32 docB = keccak256("amendment-B.pdf");
        (uint256 aon, bytes memory aos, uint256 acn, bytes memory acs) = _amendSigs(subId, a, docA, 1, dl);
        (uint256 bon, bytes memory bos, uint256 bcn, bytes memory bcs) = _amendSigs(subId, b, docB, 1, dl);

        vm.prank(gateway);
        subs.amend(subId, a, docA, 1, dl, aon, aos, acn, acs);
        assertEq(subs.getSubscription(subId).version, 2);

        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(SubscriptionManager.StaleVersion.selector, 2, 1));
        subs.amend(subId, b, docB, 1, dl, bon, bos, bcn, bcs);
        assertEq(subs.getSubscription(subId).terms.allowanceKm, 2_000);
    }

    function test_Conflicting_SecondReadingForSamePeriod() public {
        uint256 subId = _activeSubscription();
        uint256 first = _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 12_100, 0);
        AttestationRegistry.AttestInput memory a = _attestInput(subId, Kind.Odometer, 1, 11_450, 0);
        bytes memory sig = _attestSig(inspectorKey, a);
        vm.prank(gateway);
        vm.expectRevert(
            abi.encodeWithSelector(AttestationRegistry.ConflictingAttestation.selector, subId, Kind.Odometer, 1, first)
        );
        att.attest(a, inspector, sig);
    }

    function test_Conflicting_OdometerCannotGoBack() public {
        uint256 subId = _activeSubscription();
        AttestationRegistry.AttestInput memory a = _attestInput(subId, Kind.Odometer, 1, 9_000, 0);
        bytes memory sig = _attestSig(telematicsKey, a);
        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(AttestationRegistry.OdometerDecrease.selector, 10_000, 9_000));
        att.attest(a, telematics, sig);
    }

    function test_Conflicting_NoAmendmentWhileDisputed() public {
        uint256 subId = _activeSubscription();
        uint256 r = _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 12_100, 0);
        _closeAndInvoice(subId, 1);
        _openDispute(subId, 1, r, 300_00);
        Terms memory t = _terms();
        t.monthlyFee = 2_000_00;
        uint256 dl = block.timestamp + 1 hours;
        (uint256 on, bytes memory os, uint256 cn, bytes memory cs) = _amendSigs(subId, t, bytes32(0), 1, dl);
        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(SubscriptionManager.InvalidState.selector, subId, SubState.InDispute));
        subs.amend(subId, t, bytes32(0), 1, dl, on, os, cn, cs);
    }

    function test_PaymentReleasedToFundAfterAssignment() public {
        uint256 subId = _activeSubscription();
        vm.prank(operator);
        uint256 id = recv.assign(subId, 1, 24, fund);
        uint256 n = _nonce();
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig = _sign(customerKey, address(recv), keccak256(abi.encode(recv.ACK_TYPEHASH(), id, n, dl)));
        vm.prank(gateway);
        recv.acknowledge(id, n, dl, sig);
        vm.prank(fund);
        recv.accept(id);
        assertEq(recv.ownerOf(subId, 1), fund);

        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 11_400, 0);
        uint256 amount = _closeAndInvoice(subId, 1);
        assertEq(amount, FEE);

        _pix(subId, 1, amount, keccak256("pix-E2E-0001"));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vault.release(subId, 1);

        assertEq(brs.balanceOf(treasury), PLATFORM_FEE);
        assertEq(brs.balanceOf(fund), FEE - PLATFORM_FEE);
        assertEq(brs.balanceOf(operator), 0);
        assertEq(brs.balanceOf(address(vault)), 0);
    }

    function test_DisputedReadingCorrected_PartialSettlementAndRefund() public {
        uint256 subId = _activeSubscription();
        uint256 bad = _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 12_100, 0);
        uint256 amount = _closeAndInvoice(subId, 1);
        assertEq(amount, FEE + 600 * RATE);

        _pix(subId, 1, amount, keccak256("pix-1"));
        uint256 dId = _openDispute(subId, 1, bad, 600 * RATE);
        assertEq(uint8(subs.getSubscription(subId).state), uint8(SubState.InDispute));

        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vault.release(subId, 1);
        assertEq(brs.balanceOf(operator), FEE - PLATFORM_FEE);
        assertEq(brs.balanceOf(treasury), PLATFORM_FEE);
        assertEq(brs.balanceOf(address(vault)), 300_00);

        uint256 fixed_ = _attest(inspectorKey, inspector, subId, Kind.Odometer, 1, 11_450, bad);
        assertEq(att.getAttestation(bad).supersededBy, fixed_);
        assertEq(att.getAttestation(bad).value, 12_100);

        vm.prank(inspector);
        disputes.resolve(dId, DisputeManager.Status.Corrected, keccak256("inspection-report.pdf"));

        BillingEngine.Charge memory c = billing.chargeOf(subId, 1);
        assertEq(c.amount, FEE);
        assertEq(c.revision, 1);
        assertEq(c.invoiceHash, bytes32(0));
        assertEq(brs.balanceOf(customer), 300_00);
        assertEq(brs.balanceOf(address(vault)), 0);
        assertEq(uint8(subs.getSubscription(subId).state), uint8(SubState.Active));
    }

    function test_DisputeUpheld_HeldAmountGoesToOwner() public {
        uint256 subId = _activeSubscription();
        uint256 r = _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 12_100, 0);
        uint256 amount = _closeAndInvoice(subId, 1);
        _pix(subId, 1, amount, keccak256("pix-1"));
        uint256 dId = _openDispute(subId, 1, r, 300_00);
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vault.release(subId, 1);
        vm.prank(inspector);
        disputes.resolve(dId, DisputeManager.Status.Upheld, keccak256("gps-confirms-reading"));
        assertEq(brs.balanceOf(operator), amount - PLATFORM_FEE);
        assertEq(brs.balanceOf(customer), 0);
    }

    function test_DisputeCannotClaimCorrectionWithoutSignedCorrection() public {
        uint256 subId = _activeSubscription();
        uint256 r = _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 12_100, 0);
        _closeAndInvoice(subId, 1);
        uint256 dId = _openDispute(subId, 1, r, 300_00);
        vm.prank(inspector);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.NoCorrection.selector, r));
        disputes.resolve(dId, DisputeManager.Status.Corrected, bytes32(0));
    }

    function test_DisputeAfterReleaseIsRejected() public {
        uint256 subId = _activeSubscription();
        uint256 r = _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 12_100, 0);
        uint256 amount = _closeAndInvoice(subId, 1);
        _pix(subId, 1, amount, keccak256("pix-1"));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vault.release(subId, 1);
        DisputeManager.OpenInput memory d =
            DisputeManager.OpenInput(subId, 1, r, 300_00, bytes32(0), 77, block.timestamp + 1);
        bytes memory sig = _sign(
            customerKey,
            address(disputes),
            keccak256(abi.encode(disputes.OPEN_TYPEHASH(), subId, 1, r, 300_00, bytes32(0), 77, d.deadline))
        );
        vm.prank(gateway);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.AlreadyReleased.selector, subId, 1));
        disputes.openDispute(d, customer, sig);
    }

    function test_Reconciliation_PixBeforeInvoiceIsNotMinted() public {
        uint256 subId = _activeSubscription();
        vm.prank(nora);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.PeriodNotBilled.selector, subId, 1));
        brs.mintForPix(address(vault), FEE, keccak256("pix-early"), abi.encode(subId, 1));
        assertFalse(brs.pixMinted(keccak256("pix-early")));
    }

    function test_Reconciliation_DuplicateWebhookCannotMintTwice() public {
        uint256 subId = _activeSubscription();
        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 11_000, 0);
        _closeAndInvoice(subId, 1);
        _pix(subId, 1, FEE, keccak256("pix-1"));
        vm.prank(nora);
        vm.expectRevert(abi.encodeWithSelector(TestBRS.DuplicatePix.selector, keccak256("pix-1")));
        brs.mintForPix(address(vault), FEE, keccak256("pix-1"), abi.encode(subId, 1));
        assertEq(brs.totalSupply(), FEE);
    }

    function test_Reconciliation_UnderpaidBlocksRelease() public {
        uint256 subId = _activeSubscription();
        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 11_000, 0);
        _closeAndInvoice(subId, 1);
        _pix(subId, 1, 2_000_00, keccak256("pix-partial"));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.Underpaid.selector, 2_000_00, FEE));
        vault.release(subId, 1);
        _pix(subId, 1, 169_00, keccak256("pix-complement"));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vault.release(subId, 1);
        assertEq(brs.balanceOf(operator), FEE - PLATFORM_FEE);
    }

    function test_Reconciliation_DoublePaymentRefunded() public {
        uint256 subId = _activeSubscription();
        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 11_000, 0);
        _closeAndInvoice(subId, 1);
        _pix(subId, 1, FEE, keccak256("pix-a"));
        _pix(subId, 1, FEE, keccak256("pix-b"));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vault.release(subId, 1);
        assertEq(brs.balanceOf(customer), FEE);
        _pix(subId, 1, FEE, keccak256("pix-c"));
        assertEq(brs.balanceOf(customer), 2 * FEE);
        assertEq(brs.balanceOf(address(vault)), 0);
    }

    function test_Reconciliation_NoReleaseWithoutLegalInvoice() public {
        uint256 subId = _activeSubscription();
        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 11_000, 0);
        vm.prank(operator);
        billing.closePeriod(subId, 1);
        _pix(subId, 1, FEE, keccak256("pix-1"));
        vm.warp(block.timestamp + WINDOW);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.InvoiceNotAnchored.selector, subId, 1));
        vault.release(subId, 1);
    }

    function test_Reconciliation_NoReleaseInsideDisputeWindow() public {
        uint256 subId = _activeSubscription();
        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 11_000, 0);
        _closeAndInvoice(subId, 1);
        _pix(subId, 1, FEE, keccak256("pix-1"));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.DisputeWindowOpen.selector, block.timestamp + WINDOW));
        vault.release(subId, 1);
    }

    function testFuzz_BillingFormula(uint32 driven) public {
        uint256 subId = _activeSubscription();
        _attest(telematicsKey, telematics, subId, Kind.Odometer, 1, 10_000 + uint256(driven), 0);
        uint256 amount = _closeAndInvoice(subId, 1);
        uint256 excess = driven > ALLOWANCE ? driven - ALLOWANCE : 0;
        assertEq(amount, FEE + excess * RATE);
    }
}
