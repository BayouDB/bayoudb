#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out=apps/web/lib/grpc/generated
mkdir -p "$out"
python -m grpc_tools.protoc -Ibayoudb=proto/bayou/query/v1 --python_out=sdks/python --pyi_out=sdks/python --grpc_python_out=sdks/python proto/bayou/query/v1/query.proto
python -m grpc_tools.protoc -Iproto/bayou/query/v1 \
 --plugin=protoc-gen-ts_proto=sdks/typescript/node_modules/.bin/protoc-gen-ts_proto --ts_proto_out="$out" \
 --ts_proto_opt=outputServices=grpc-js,useDate=timestamp,oneof=unions-value,stringEnums=true,outputJsonMethods=false,esModuleInterop=true,useOptionals=messages,env=node,useExactTypes=false query.proto
# ts-proto accepts early group terminators and can read past a nested boundary.
# Reject those before a partial request can lose a predicate. Guard the pinned
# generator layout so upgrades fail loudly if these checks no longer apply.
python - "$out" <<'PY'
from pathlib import Path
import sys
import re

root = Path(sys.argv[1])
for path in [root / "query.ts", root / "google/protobuf/timestamp.ts", root / "google/protobuf/duration.ts"]:
    source = path.read_text()
    count = source.count("const previousRecursionDepth =")
    assert count and source.count("const tag = reader.uint32();") == count
    assert source.count("      return message;\n    } finally") == count
    source = source.replace("const tag = reader.uint32();", """const [field, wire] = reader.tag();
        if (wire === 3 || wire === 4) throw new Error("unexpected protobuf group");
        const tag = field * 8 + wire;""")
    source = source.replace("      return message;\n    } finally", """      if (reader.pos !== end) throw new Error("invalid protobuf length");
      return message;
    } finally""")
    source = source.replace("while (reader.pos < end2) {", """if (end2 > end || (end2 - reader.pos) % 8) throw new Error("invalid packed doubles");
              while (reader.pos < end2) {""")
    # Known fields with an incompatible wire type must not be skipped.
    source = source.replace('\n              break;', '\n              throw new Error("invalid protobuf wire type");')
    source = source.replace('\n            break;', '\n            throw new Error("invalid packed field");')
    source = source.replace('reader.string()', 'reader.string(true)')
    # Decode singular submessages into the prior value. A different oneof
    # arm clears it, while repeated fields always append fresh instances.
    source, n = re.subn(r'(decode\(input: BinaryReader \| Uint8Array, length\?: number)\): (\w+)', r'\1, prior?: \2): \2', source)
    assert n == count + 1
    source, n = re.subn(r'const message = (createBase\w+\(\));\n      while', r'const message = prior ?? \1;\n      while', source)
    assert n == count
    source = re.sub(r'(message\.\w+) = (\w+\.decode\(reader, reader.uint32\(\))\);', r'\1 = \2, \1);', source)
    source = re.sub(r'(message\.\w+) = \{ \$case: "(\w+)", value: (\w+\.decode\(reader, reader.uint32\(\))\) \};', r'\1 = { $case: "\2", value: \3, \1?.$case === "\2" ? \1.value : undefined) };', source)
    assert not re.search(r'message\.\w+ = .*\.decode\(reader, reader.uint32\(\)\)', source)
    # All lengths, including those in string() and skip(), use uint32().
    # Preserve signed int32 decoding (negative values use ten bytes).
    assert source.count("new BinaryReader(input)") == count
    source = source.replace("new BinaryReader(input)", "strictReader(input)")
    source += """
function strictReader(input: Uint8Array): BinaryReader {
  const reader = new BinaryReader(input);
  const read = reader.uint32.bind(reader);
  const checked64 = (read64: typeof reader.int64) => () => {
    const start = reader.pos;
    const value = read64();
    if (reader.pos - start === 10 && input[start + 9]! > 1) throw new Error("protobuf int64 overflow");
    return value;
  };
  reader.int64 = checked64(reader.int64.bind(reader));
  reader.uint64 = checked64(reader.uint64.bind(reader));
  const skip = reader.skip.bind(reader);
  reader.skip = (wire, field, depth) => {
    if (wire !== 0) return skip(wire, field, depth);
    const start = reader.pos;
    reader.int64();
    return input.subarray(start, reader.pos);
  };
  reader.int32 = () => {
    const value = Number(reader.int64());
    if (value < -2147483648 || value > 4294967295) throw new Error("protobuf int32 overflow");
    return value | 0;
  };
  reader.bool = () => Number(reader.int64()) !== 0;
  reader.uint32 = () => {
    const start = reader.pos;
    const value = read();
    const size = reader.pos - start;
    if (size > 5 || (size === 5 && input[start + 4]! > 15)) throw new Error("protobuf uint32 overflow");
    return value;
  };
  return reader;
}
"""
    path.write_text(source)
PY
