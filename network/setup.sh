#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")"

IMG="hyperledger/besu@sha256:fc1813d67d630d7660eea6ee555c01e73bfecda3e54d24f9484c1c4a52c6fcb0"
NODES=(val-leasechain val-operator val-fidc val-nora rpc)
declare -A IP=([val-leasechain]=172.29.0.11 [val-operator]=172.29.0.12 [val-fidc]=172.29.0.13 [val-nora]=172.29.0.14 [rpc]=172.29.0.15)

if [[ -f genesis.json ]]; then
  echo "genesis.json already exists; network preserved. Delete network/genesis.json and network/nodes/ to start a new chain."
  exit 0
fi

rm -rf generated && mkdir -p generated nodes
cat > generated/qbft-config.json <<'EOF'
{
  "genesis": {
    "config": {
      "chainId": 2026,
      "berlinBlock": 0,
      "londonBlock": 0,
      "shanghaiTime": 0,
      "cancunTime": 0,
      "zeroBaseFee": true,
      "contractSizeLimit": 49152,
      "qbft": {
        "blockperiodseconds": 2,
        "emptyblockperiodseconds": 10,
        "epochlength": 30000,
        "requesttimeoutseconds": 4
      }
    },
    "nonce": "0x0",
    "timestamp": "0x0",
    "gasLimit": "0x1c9c380",
    "difficulty": "0x1",
    "mixHash": "0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365",
    "coinbase": "0x0000000000000000000000000000000000000000",
    "alloc": {}
  },
  "blockchain": { "nodes": { "generate": true, "count": 5 } }
}
EOF

echo "== generating keys and genesis with besu operator generate-blockchain-config"
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/generated:/work" "$IMG" \
  operator generate-blockchain-config --config-file=/work/qbft-config.json --to=/work/out --private-key-file-name=key >/dev/null

mapfile -t ADDRS < <(ls generated/out/keys | sort)
for i in "${!NODES[@]}"; do
  n=${NODES[$i]}
  mkdir -p "nodes/$n/data"
  cp "generated/out/keys/${ADDRS[$i]}/key" "nodes/$n/data/key"
  echo "${ADDRS[$i]}" > "nodes/$n/address"
  sed 's/^0x//' "generated/out/keys/${ADDRS[$i]}/key.pub" > "nodes/$n/nodeid"
done

python3 - "${ADDRS[@]:0:4}" <<'PY'
import json, sys

def rlp_bytes(b):
    if len(b) == 1 and b[0] < 0x80: return b
    if len(b) <= 55: return bytes([0x80 + len(b)]) + b
    raise ValueError
def rlp_list(items):
    p = b''.join(items)
    if len(p) <= 55: return bytes([0xc0 + len(p)]) + p
    L = len(p).to_bytes((len(p).bit_length() + 7) // 8, 'big')
    return bytes([0xf7 + len(L)]) + L + p

validators = sys.argv[1:]
extra = rlp_list([rlp_bytes(b'\x00' * 32),
                  rlp_list([rlp_bytes(bytes.fromhex(a[2:])) for a in validators]),
                  rlp_list([]), rlp_bytes(b''), rlp_list([])])
g = json.load(open('generated/out/genesis.json'))
g['extraData'] = '0x' + extra.hex()
json.dump(g, open('genesis.json', 'w'), indent=2)
print('validators:', validators)
PY

ENODES=()
for n in "${NODES[@]}"; do ENODES+=("enode://$(cat nodes/$n/nodeid)@${IP[$n]}:30303"); done
{
  echo "nodes-allowlist=["
  for i in "${!ENODES[@]}"; do sep=","; [[ $i -eq $((${#ENODES[@]} - 1)) ]] && sep=""; echo "  \"${ENODES[$i]}\"$sep"; done
  echo "]"
} > nodes-allowlist.toml
echo "BOOTNODES=$(IFS=,; echo "${ENODES[*]:0:4}")" > .env
chmod 644 genesis.json nodes-allowlist.toml
chmod -R go+rX nodes
echo "== done. Start with: docker compose -f network/docker-compose.yml up -d"
