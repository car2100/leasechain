// SPDX-License-Identifier: MIT
pragma solidity ^0.8.25;

import {Test} from "forge-std/Test.sol";
import {RoleRegistry, Roles} from "../src/RoleRegistry.sol";
import {PlanRegistry} from "../src/PlanRegistry.sol";
import {SubscriptionManager, IAttestationView} from "../src/SubscriptionManager.sol";
import {AttestationRegistry} from "../src/AttestationRegistry.sol";
import {BillingEngine} from "../src/BillingEngine.sol";
import {ReceivablesRegistry} from "../src/ReceivablesRegistry.sol";
import {SettlementVault} from "../src/SettlementVault.sol";
import {DisputeManager} from "../src/DisputeManager.sol";
import {TestBRS} from "../src/TestBRS.sol";
import {Terms, Kind} from "../src/Types.sol";

abstract contract LeaseChainBase is Test {
    RoleRegistry reg;
    PlanRegistry plans;
    SubscriptionManager subs;
    AttestationRegistry att;
    BillingEngine billing;
    ReceivablesRegistry recv;
    SettlementVault vault;
    DisputeManager disputes;
    TestBRS brs;

    address governor;
    address gateway;
    address treasury;
    address operator;
    uint256 operatorKey;
    address customer;
    uint256 customerKey;
    address inspector;
    uint256 inspectorKey;
    address telematics;
    uint256 telematicsKey;
    address workshop;
    uint256 workshopKey;
    address nora;
    address fund;
    address fundB;
    address outsider;
    uint256 outsiderKey;

    uint256 constant FEE = 2_169_00;
    uint256 constant ALLOWANCE = 1_500;
    uint256 constant RATE = 50;
    uint256 constant WINDOW = 3 days;
    uint256 constant PLATFORM_FEE = 35_00;
    bytes32 constant VEHICLE = keccak256("salt|VIN-FICTICIO-0001|asset-7f3a");
    bytes32 constant CONTRACT_PDF = keccak256("contract-v1.pdf");

    uint256 nonceSeq = 1;

    function setUp() public virtual {
        vm.warp(1_790_000_000);
        governor = makeAddr("governor");
        gateway = makeAddr("gateway");
        treasury = makeAddr("treasury");
        (operator, operatorKey) = makeAddrAndKey("operator");
        (customer, customerKey) = makeAddrAndKey("customer");
        (inspector, inspectorKey) = makeAddrAndKey("inspector");
        (telematics, telematicsKey) = makeAddrAndKey("telematics");
        (workshop, workshopKey) = makeAddrAndKey("workshop");
        nora = makeAddr("nora");
        fund = makeAddr("fund");
        fundB = makeAddr("fundB");
        (outsider, outsiderKey) = makeAddrAndKey("outsider");

        reg = new RoleRegistry(governor, "LEASECHAIN", "LeaseChain");
        plans = new PlanRegistry(reg);
        subs = new SubscriptionManager(reg, plans);
        att = new AttestationRegistry(reg, subs);
        billing = new BillingEngine(reg, subs, att);
        recv = new ReceivablesRegistry(reg, subs);
        brs = new TestBRS(reg);
        vault = new SettlementVault(reg, brs, subs, billing, recv, treasury);
        disputes = new DisputeManager(reg, subs, att, billing, vault);

        vm.startPrank(governor);
        subs.wire(IAttestationView(address(att)));
        _member(gateway, "LEASECHAIN", Roles.RELAYER);
        _member(treasury, "LEASECHAIN", Roles.PLATFORM);
        _member(operator, "FROTASUL", Roles.OPERATOR);
        _member(customer, "LOGISTICA", Roles.SUBSCRIBER);
        _member(inspector, "VISTORIA", Roles.INSPECTOR);
        _member(telematics, "TELEMETRIA", Roles.TELEMATICS);
        _member(workshop, "OFICINA", Roles.WORKSHOP);
        _member(nora, "NORA", Roles.TOKEN_ISSUER);
        _member(fund, "FIDC", Roles.FINANCIER);
        _member(fundB, "FIDC-B", Roles.FINANCIER);
        _member(address(vault), "LEASECHAIN", Roles.SYSTEM);
        _member(address(disputes), "LEASECHAIN", Roles.SYSTEM);
        vm.stopPrank();
    }

    function _member(address a, bytes32 org, bytes32 role) internal {
        bytes32[] memory r = new bytes32[](1);
        r[0] = role;
        reg.registerMember(a, org, string(abi.encodePacked(org)), r);
    }

    function _terms() internal pure returns (Terms memory) {
        return Terms(FEE, ALLOWANCE, RATE, 24, WINDOW, PLATFORM_FEE);
    }

    function _nonce() internal returns (uint256) {
        return nonceSeq++;
    }

    function _sign(uint256 key, address verifying, bytes32 structHash) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("LeaseChain"),
                keccak256("1"),
                block.chainid,
                verifying
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _offer() internal returns (uint256 subId) {
        vm.startPrank(operator);
        uint256 planId = plans.publishPlan(_terms());
        subId = subs.createOffer(planId, customer, VEHICLE, CONTRACT_PDF);
        vm.stopPrank();
    }

    function _accept(uint256 subId) internal {
        bytes32 th = subs.termsHashOf(subId);
        uint256 n = _nonce();
        uint256 dl = block.timestamp + 1 hours;
        bytes memory sig =
            _sign(customerKey, address(subs), keccak256(abi.encode(subs.ACCEPT_TYPEHASH(), subId, th, n, dl)));
        vm.prank(gateway);
        subs.accept(subId, th, n, dl, sig);
    }

    function _attestInput(uint256 subId, Kind kind, uint256 period, uint256 value, uint256 supersedes)
        internal
        returns (AttestationRegistry.AttestInput memory a)
    {
        a = AttestationRegistry.AttestInput({
            subId: subId,
            kind: kind,
            period: period,
            value: value,
            evidenceHash: keccak256(abi.encode("evidence", subId, kind, period, value)),
            supersedes: supersedes,
            nonce: _nonce(),
            deadline: block.timestamp + 1 hours
        });
    }

    function _attestSig(uint256 key, AttestationRegistry.AttestInput memory a) internal view returns (bytes memory) {
        return _sign(
            key,
            address(att),
            keccak256(
                abi.encode(
                    att.ATTEST_TYPEHASH(),
                    a.subId,
                    uint8(a.kind),
                    a.period,
                    a.value,
                    a.evidenceHash,
                    a.supersedes,
                    a.nonce,
                    a.deadline
                )
            )
        );
    }

    function _attest(
        uint256 key,
        address issuer,
        uint256 subId,
        Kind kind,
        uint256 period,
        uint256 value,
        uint256 supersedes
    ) internal returns (uint256) {
        AttestationRegistry.AttestInput memory a = _attestInput(subId, kind, period, value, supersedes);
        bytes memory sig = _attestSig(key, a);
        vm.prank(gateway);
        return att.attest(a, issuer, sig);
    }

    function _activeSubscription() internal returns (uint256 subId) {
        subId = _offer();
        _accept(subId);
        uint256 d = _attest(inspectorKey, inspector, subId, Kind.Delivery, 0, 10_000, 0);
        vm.prank(operator);
        subs.activate(subId, d);
    }

    function _closeAndInvoice(uint256 subId, uint256 period) internal returns (uint256 amount) {
        vm.startPrank(operator);
        amount = billing.closePeriod(subId, period);
        billing.anchorInvoice(subId, period, keccak256(abi.encode("invoice", subId, period, amount)));
        vm.stopPrank();
    }

    function _pix(uint256 subId, uint256 period, uint256 amount, bytes32 pixRef) internal {
        vm.prank(nora);
        brs.mintForPix(address(vault), amount, pixRef, abi.encode(subId, period));
    }

    function _openDispute(uint256 subId, uint256 period, uint256 attId, uint256 amount) internal returns (uint256) {
        DisputeManager.OpenInput memory d = DisputeManager.OpenInput({
            subId: subId,
            period: period,
            attestationId: attId,
            amount: amount,
            evidenceHash: keccak256("customer-gps-log.pdf"),
            nonce: _nonce(),
            deadline: block.timestamp + 1 hours
        });
        bytes memory sig = _sign(
            customerKey,
            address(disputes),
            keccak256(
                abi.encode(
                    disputes.OPEN_TYPEHASH(),
                    d.subId,
                    d.period,
                    d.attestationId,
                    d.amount,
                    d.evidenceHash,
                    d.nonce,
                    d.deadline
                )
            )
        );
        vm.prank(gateway);
        return disputes.openDispute(d, customer, sig);
    }

    function _amendSigs(uint256 subId, Terms memory t, bytes32 doc, uint256 version, uint256 dl)
        internal
        returns (uint256 on, bytes memory os, uint256 cn, bytes memory cs)
    {
        bytes32 nh = subs.previewTermsHash(subId, t, doc);
        on = _nonce();
        cn = _nonce();
        os = _sign(operatorKey, address(subs), keccak256(abi.encode(subs.AMEND_TYPEHASH(), subId, nh, version, on, dl)));
        cs = _sign(customerKey, address(subs), keccak256(abi.encode(subs.AMEND_TYPEHASH(), subId, nh, version, cn, dl)));
    }
}
