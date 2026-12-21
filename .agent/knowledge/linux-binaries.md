# Linux binaries: AOT and CPUs without AVX2

Checked 2026-12-21 with Bun 1.5.0 on linux-x64 (glibc).

- `--aot` works only for the platform it runs on: `--target` with another OS, architecture or libc (musl) ends with "--aot can't cross-compile". Any linux-x64 glibc machine can build for another one; it does not have to be the machine that will run the binary.
- A CPU without AVX2 (older thin clients and mini PCs used as Klipper hosts) needs no special build. Bun ships one x64 binary that needs only SSE4.2 and picks AVX2 code at run time; `bun-linux-x64-baseline` is an alias kept for old scripts (the 1.4.5 and 1.5.0 archives contain the same `bun` as `bun-linux-x64`). The v1.5.4 release's `linux-x64` binary runs on such CPUs too.
- To test without such a CPU, run the binary under `qemu-x86_64 -cpu Nehalem` (no AVX at all) or `-cpu max,avx2=off`; both stop with an illegal instruction on AVX2 code. Put the command in a small executable wrapper script that passes on its arguments (`exec qemu-x86_64 -cpu Nehalem /path/to/binary "$@"`) and run `bun scripts/mcp-smoke.ts <script>`: it covers photo correction and the ladder tools (about 30 s). On 2026-12-21 the v1.5.4 release binary and the default, `bun-linux-x64` and baseline AOT builds all passed with both CPU settings.
- To build on the Klipper host itself, note that the Bun release archive has only `bun`; `scripts/compile.ts` calls `bunx`, so add a `bunx` symlink to `bun` on `PATH`.
