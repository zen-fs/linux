#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Build `process.ts` out of `process.c`. This needs clang, lld, and `wasm-opt` from Binaryen.
set -e
cd "$(dirname "$0")"
built=$(mktemp)
trap 'rm "$built"' EXIT

# Exporting the table keeps `wasm-opt` from removing signal handlers, which nothing in the program calls.
# A function at the start of the table would have the same pointer as `SIG_IGN`.
clang --target=wasm32 -O1 -nostdlib -matomics -mbulk-memory -Wl,--shared-memory,--max-memory=16777216,--export-memory,--export-table,--table-base=2 process.c -o "$built"
${WASM_OPT:-wasm-opt} --enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext "$built" \
	--asyncify --pass-arg=asyncify-imports@wali.SYS_fork,wali.sigsetjmp -Oz --strip-debug --strip-producers -o "$built"

cat > process.ts <<END
// SPDX-License-Identifier: LGPL-3.0-or-later
// Made from \`process.c\` by \`process.sh\`

export const process_program = '$(base64 -w 0 "$built")';
END
