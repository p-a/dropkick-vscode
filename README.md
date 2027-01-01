# Dropkick for Visual Studio Code

Write, build and debug Commodore 64 assembly in VS Code. Dropkick understands KickAssembler syntax, checks your code as you type and builds PRGs and disk images. Connect VICE to step through source, watch CPU registers and inspect memory as it changes.

**[Install in VS Code](#install-in-vs-code)** · [Download a VSIX](#1-download-one-vsix-file) · [![Release v0.1.2](https://img.shields.io/badge/release-v0.1.2-16734b)](https://github.com/p-a/dropkick-vscode/releases/tag/v0.1.2)

## Contents

1. [Install in VS Code](#install-in-vs-code) — [download](#1-download-one-vsix-file), [install](#2-install-the-file) and [build your first program](#3-check-that-it-works)
2. [Set up a project](#set-up-a-project) — Studio, existing KickAssembler projects, [profiles](#build-profiles) and [targets](#choosing-a-target)
3. [Edit and inspect code](#edit-and-inspect-code) — navigation, [formatting](#formatting), assembly listings and timing
4. [Run and debug in VICE](#run-and-debug-in-vice) — [registers](#cpu-registers-and-vectors), [breakpoints](#breakpoints), [call stack](#call-stack-and-saved-registers) and [live memory](#visual-memory-map-and-timing)
5. [Test and profile](#test-and-profile) — routine tests, [performance](#performance-tests), [replay](#from-a-failed-test-to-a-vice-session) and [CI](#portable-project-kit)
6. [Configuration](#configuration) — settings and [Ultimate 64 deployment](#ultimate-64-deployment)
7. [Development](#development) — building, testing and packaging the extension
8. [Acknowledgments](#acknowledgments)

## Install in VS Code

Use **VS Code desktop 1.90 or later**. The extension includes the [Dropkick assembler](https://github.com/p-a/dropkick). You can build your first program without installing Java, VICE or a separate copy of Dropkick.

### 1. Download one VSIX file

Choose the file for the computer running VS Code. On a Mac, check **Apple menu → About This Mac**. Look for an Apple M-series chip or an Intel processor. Save the `.vsix` file as it is. Leave it unopened until step 2.

| Your computer | Download v0.1.2 |
| --- | --- |
| Mac with Apple silicon (M-series) | [dropkick-darwin-arm64.vsix](https://github.com/p-a/dropkick-vscode/releases/download/v0.1.2/dropkick-darwin-arm64.vsix) |
| Mac with an Intel processor | [dropkick-darwin-x64.vsix](https://github.com/p-a/dropkick-vscode/releases/download/v0.1.2/dropkick-darwin-x64.vsix) |
| Windows x64 (Intel or AMD) | [dropkick-win32-x64.vsix](https://github.com/p-a/dropkick-vscode/releases/download/v0.1.2/dropkick-win32-x64.vsix) |
| Linux x64 (Intel or AMD) | [dropkick-linux-x64.vsix](https://github.com/p-a/dropkick-vscode/releases/download/v0.1.2/dropkick-linux-x64.vsix) |

The [release page](https://github.com/p-a/dropkick-vscode/releases/tag/v0.1.2) lists the same files under **Assets**. Use [SHA256SUMS](https://github.com/p-a/dropkick-vscode/releases/download/v0.1.2/SHA256SUMS) to verify your download.

### 2. Install the file

1. Open **Visual Studio Code**.
2. Open the Command Palette with **Cmd+Shift+P** on macOS or **Ctrl+Shift+P** on Windows and Linux.
3. Type **Install from VSIX** and select **Extensions: Install from VSIX…**.
4. Select the `.vsix` file you downloaded and click **Install**. Reload VS Code if prompted.

You can also use the **…** menu at the top of the Extensions view. See [VS Code’s VSIX installation guide](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_install-from-a-vsix).

### 3. Check that it works

Open a folder you trust and create a file named `main.asm`. Paste this example and save it.

```asm
* = $1000
lda #$06
sta $d020
rts
```

Look for **Dropkick** in the bottom-right language selector. If another language is selected, click it and choose **Dropkick**. Open the Command Palette again and run **Dropkick: Build**. A successful build produces `main.prg`. Run **Dropkick: Check Environment** to inspect your setup.

### Optional tools

- **Native CLI and language server** — In a trusted workspace, run **Dropkick: Install Matching Native Tools** and then **Developer: Reload Window**. The extension verifies the bundled tools before updating your settings. **Dropkick: Restore Previous Native Tools** restores your previous settings.
- **VICE debugging** — Install VICE separately. In VS Code’s **User Settings**, search for `dropkick.vice.path` and set it to the full path of `x64sc` or `x64sc.exe`. Open your program’s entry file and press **F5**.

## Set up a project

### Dropkick Studio

The Studio sidebar suggests next actions based on your current project, diagnostics, tests and debugger. Use the status bar to switch targets, profiles and video presets, check the engine, or open the dashboard.

Open the Dropkick activity bar or **Get Started → Build a C64 program**. Select a target and profile, build, and inspect memory or launch a debugger. **Check Environment** checks the bundled runtime, native CLI, language server and VICE paths. Select a row to open its settings. Native analysis requires a matching protocol version. On mismatch the extension logs the failure and uses its bundled worker.

**Compare Recent Builds** compares two successful PRGs by load address, including bytes added or removed. Studio keeps the latest 20 build records in memory for this session. This history is separate from the live assembly used for editing.

### Build a program

Run **Dropkick: Build** (`Cmd/Ctrl+Alt+B`) to assemble the active program. The extension uses a matching native CLI when available and otherwise uses the bundled WebAssembly assembler. The CLI can also emit VICE symbols (`.vs`), a symbol file (`.sym`) and a memory report (`-showmem`).

The bundled assembler and Rust analysis engine come from the same Dropkick build. Update your separately installed CLI alongside the extension or set `dropkick.preferWasmBuild` to `true` for matching assembly behavior. External executable plugins require the native CLI.

Builds can write D64 (up to 40 tracks), G64, D81, and `createFile` outputs. Run and Debug select a PRG with data, skipping files that contain only a load address.

### Import an existing KickAssembler project

Run **Dropkick: Discover Project and Import KickAss.cfg** to choose an entry and review missing project and launch files. The importer recognizes `-libdir`, `-odir` and `-define` and reports unsupported options. Existing files are preserved. Project output paths are relative to the project root.

For a trusted project, **Compare Project with KickAssembler 5.25** runs your local JAR against a temporary project copy. It compares default and named files, indexes D64 contents, checks parsed labels, reported memory ranges, printed values and diagnostic positions, and links the first mapped PRG mismatch. A configured seed is injected only into the temporary Java input.

The optional `dropkick.compatibility.json` accepts a nonnegative `floatTolerance` for standalone numeric print lines and an `accepted` array. Each entry requires `file` (`reference.prg` for the default), `dropkick` and `kick` (exact lowercase SHA-256 digests), and `reason`. Accepted differences remain visible and unused exceptions fail comparison. The copy is not a security sandbox.

### Build profiles

Save an optional `dropkick.json` at the workspace root. Both the CLI and VS Code use the same Rust parser. Paths are relative to the project file. A profile inherits omitted values and replaces any lists it supplies.

```json
{
  "entry": "src/main.asm",
  "output": "build",
  "libDirs": ["lib"],
  "defaultProfile": "debug",
  "profiles": {
    "debug": { "defines": ["DEBUG"], "seed": 42 },
    "release": { "defines": [], "strictKickass": true }
  }
}
```

Run `dropkick` from the project directory, `dropkick --profile release`, or `dropkick --project demo/dropkick.json --profile debug`. Put project selectors before build options. Invoking `dropkick main.asm` keeps the existing single-file behavior. Keep plugins, credentials, deployment options and executable paths outside the project file.

In VS Code, choose **Dropkick: Select Build Profile** from the Command Palette or the status bar. The selection is stored in `dropkick.profile`. Project fields take precedence over equivalent editor settings unless you explicitly select a target. Changes to the saved file or profile rerun live checks. Restart a running debug target to load the new build.

### Named targets and build records

Add `"targets": {"intro": {"entry": "intro.asm", "output": "build/intro"}}` to `dropkick.json`. Set `defaultTarget` or run **Choose Named Build Target**. Target settings override the profile, then project defaults. Lists replace inherited lists. Use `dropkick --target intro --profile debug` from the project directory or set `DROPKICK_TARGET` in the test runner. New projects include debug, release and competition profiles.

**Browse Build Outputs** reveals session outputs. **Compare Disk Contents** compares file names, types and extracted bytes in two standard D64/G64/D81 images. Directory order and free sectors are ignored. Enable `dropkick.persistBuildHistory` for the latest 100 sizes and digest prefixes in workspace storage.

For bundled builds, **Show Dependency Graph** displays filterable import links and input digests. Computed inputs without literal import links appear under the entry. **Verify Reproducible Build** assembles again from current buffers and compares binary outputs. Set a seed and enable `dropkick.incremental` for session reuse. It checks input contents and build settings and still writes outputs. Plugins, previews, unresolved lookups and test collection bypass reuse. **Rebuild** clears the cache.

**Export Build Artifact** writes a versioned JSON record with hashes, relative input paths, selected options, symbols, instructions, blocks, line tables and base64 binary outputs. **Inspect Offline Artifact** checks output digests and opens a source-linked listing as plain text with file and line numbers. CI can set `DROPKICK_ARTIFACT` to include test results. Multiple entries produce a builds array. Treat artifacts as build outputs that may contain private program data. Variable values are hashed. An artifact does not capture emulator devices.

### Choosing a target

**New Dropkick Project** creates a fresh folder with a border, raster wait or library starter. **Select Entry File** writes `dropkick.target` for the workspace folder. Choose a file to override the active profile, **Use Active Editor File** to follow the editor, or **Project / profile default** to restore the entry from `dropkick.json` and fall back to `dropkick.entryFile`. Building a file from Explorer still targets that file directly.

Build output shows elapsed time and the main PRG size when present. WASM reports allocated memory. Native builds report the PRG load span including padding. **Clean Build Outputs** removes unchanged files recorded for this entry and output directory in the current extension session. This covers WASM outputs and the native launch PRG and symbol sidecars. Other native outputs are left alone. **Rebuild** cleans and builds. Building can overwrite output files.

### Project dashboard and memory budgets

After building, **Open Project Dashboard** shows build deltas, segment sizes, free space, test results and VICE status. **Preview Segment Relocation** checks aligned gaps without rewriting the source. Example VS Code settings for reserving memory and checking a routine between two labels (exclusive stop):

```json
{
  "dropkick.memory.reserved": [{"name": "music", "start": 4096, "size": 1024}],
  "dropkick.memory.budgets": {"Code": 8192},
  "dropkick.timing.routines": {
    "draw": {"start": "draw", "stop": "done", "cycles": 100, "bytes": 64, "startLine": 10, "deadlineLine": 12}
  },
  "dropkick.timing.highlightPaths": true
}
```

Static cycle budgets estimate CPU time. Use VICE for hardware timing. In a paused local launch, **Time Travel and Bookmarks** can compare and restore up to 12 named bookmarks. Set `dropkick.vice.checkpointInterval` to 64 to record checkpoints during **Profile Next Instructions**. Recording is off by default. Reverse navigation uses up to 32 checkpoints from the current capture. It can find recorded stores and previous breakpoint addresses without evaluating breakpoint conditions again. Restoring machine state cannot undo external file writes.

**Open Project Dashboard** pins an entry until you reopen Studio from another document or use Project. Use the project, build and inspection controls to open failures or routine budgets at their source. Results distinguish full, selected, running, cancelled and outdated tests. Build a WASM listing, edit and use **Inspect Build Impact** to compare addresses, bytes, addressing modes, branch crossings and static instruction costs. Within each source file, matching looks ahead up to 63 instructions for identical bytes and addressing modes. Repeated instructions and larger edits can give ambiguous matches. Use Compare Recent Builds for byte-level comparison.

Set `dropkick.memory.layout` to e.g. `{"ddr":47,"port":55,"cia":3,"pointer":20,"spriteAddresses":[2048]}` for the assumed $0000, $0001, $DD00 and $D018 values. The model assumes high input pins and no cartridge. Relocation warnings estimate changes for direct references. Check indirect references and banking manually. Incomplete listings disable placement.

## Edit and inspect code

### Language tools

In Restricted Mode, syntax highlighting and the outline for open documents are available. Trust the folder to enable project access, tests, builds and debugging.

The default engine runs in a worker using bundled WASM. For a separate native process, build `cargo build --locked --release -p dropkick-lsp` in the Dropkick repository, set `dropkick.languageServer.path` to its absolute path in your user settings and reload the window. Trusted workspaces can use the native server. The extension falls back to WASM if startup or the protocol check fails.

Both modes use the same project files, unsaved edits, hierarchical outline, definitions, references and live assembly results.

- Use Ctrl+Space for CPU-specific instructions, directives, parameters, values, symbols, members and import paths. Signature help tracks the current argument in nested calls.
- Hover over symbols to read preceding `///` comments. Instruction hovers include the addressing mode, bytes, flags and timing where known.
- Press F2 to rename a symbol and its resolved references. Ambiguous names and scope conflicts can prevent a rename. Check the preview for generated code and conditional imports, since the index describes source before expansion.
- Semantic highlighting distinguishes declarations, parameters and inactive preprocessor lines. Colors depend on your theme.
- Use Quick Fix on a diagnostic for suggested spelling or import corrections, a long jump for a simple out-of-range branch, or guidance about addressing modes, CPUs and strict compatibility.

Inlay hints need successful live assembly. Each line shows the first emitted instruction and a count for repeated emissions. Addresses follow the logical PC, including inside `.pseudopc`. Timing ranges account for possible branch and page-crossing costs. They exclude hardware stalls. Unsupported timings, including MEGA65 and DTV, stay blank.

### Formatting

Enable `dropkick.format.enabled` for Format Document and Format Selection. Use VS Code's `editor.formatOnSave` for the `[dropkick]` language if desired. Set `dropkick.format.opcodeColumn`, `operandColumn`, `commentColumn`, `directiveSpace`, `opcodeCase`, `hexCase` and `braces` in the same settings group. Indentation follows the editor. Strict mode preserves opcode case when uppercasing is requested because KickAssembler 5.25 can parse uppercase instructions as pseudocommands.

Data tables, strings, standalone comments and macro bodies are left alone. Wrap other hand-aligned regions in `// format off` and `// format on`.

### Editing and optimization

Use **Search Instructions and Directives** to find CPU-specific forms and insert snippets. Choose `compact`, `classic` or `custom` with `dropkick.format.style` when formatting is enabled. **Toggle Inline Expansion** hides or shows macro previews. **Explore Expanded Instructions** navigates to generated instruction origins. **Find Zero Page Space** suggests contiguous addresses. Verify system use, indirect pointers and dynamic indexing yourself. A quick fix shortens four-digit zero-page operands only after confirming the emitted mode.

**Extract Selection to Include File** checks full lines against a virtual sibling file and requires byte-identical generated outputs before editing. **Check KickAssembler Migration** assembles with strict settings, lists diagnostics and offers addressing and build checks. Use KickAssembler itself for final comparison.

Suppress a review suggestion on its source line with `// dropkick-ignore FLAG,STORE` or list codes in `dropkick.analysis.disabled`. OPT covers the original optimization hints. INPUT, FLAG, LOAD, STORE, STACK, ZP, PAGE, DATA, SMC and IRQ cover register inputs, overwritten values, stack balance, aliases, page crossings, fallthrough into data, code writes and interrupt preservation. Path checks stop at unknown transfers and merges. Findings are candidates for manual inspection.

Select code to see a cycle estimate and budget bar. Select a macro call or place the caret on it for emitted instructions. **Explain Addressing Mode** reports the assembler's encoding. **Review Optimization Candidates** lists unused declarations, paths without a direct entry, repeated loads and possible zero-page savings. Check alternate entry points, indirect calls and timing-sensitive code before changing anything.

**Extract Constant, Macro or Subroutine** takes a numeric literal or whole source lines. The extension assembles both versions in memory and shows a source diff. Choose **Compare assembly** before applying to inspect instruction changes. Constant and macro extraction require identical generated file bytes. Subroutine extraction accepts straight-line code with a terminating jump or return at the end of the file. It changes addresses, uses stack space and adds a JSR/RTS pair. Check relocation, branch reach and timing yourself. The preview does not prove behavioral equivalence.

### Assembly inspection

Open a source file after successful live assembly. Run any of these Dropkick commands in the Command Palette. Each report opens beside the source and keeps the selected build. Follow links back to source with Cmd/Ctrl+click. Reopen the report to inspect a later assembly.

| Command | What it shows |
|---|---|
| Show Memory Map | C64 allocations, overlaps, gaps, change since the preceding assembly, labels, asset references and default bank layout. Free means unallocated by the program. |
| Analyze Selection Timing | Paths from the first instruction until execution leaves the selected lines. With an empty selection it uses the active file. Subroutine bodies are excluded. |
| Show Macro Expansion | Instructions emitted by the selected calls or by the current line, including repeated loop emissions and nested call sites. |
| Show Generated Assembly | Emitted instructions in order, with logical addresses, bytes and source locations. CPU-specific forms that cannot be disassembled show their mnemonic and mode. |
| Show Assembled Bytes | Raw segment data, including non-instruction bytes, before file modifiers. |
| Show Preprocessed Source | Active source in import order before macro expansion. |

Set `dropkick.timing.budget` to warn when a selection may exceed a cycle limit. The [raster estimates](https://www.c64-wiki.com/wiki/raster_time) use 63 PAL or 65 NTSC cycles per line. Optional `dropkick.timing.badLines` and `dropkick.timing.spriteLines` add an allowance of 40 cycles per bad line and two per active sprite per line. For three sprites active for five lines, enter 15 sprite lines. These are [VIC-II bus estimates](https://github.com/martinpiper/C64Docs/blob/master/VIC/vic-ii.txt). Actual stalls depend on instruction alignment and display state. Backward branches and indirect jumps can prevent a finite upper bound.

The snapshot records up to 65,536 instructions and previews up to 1 MiB of block bytes. Conditional imports and CPU settings use the current entry file. Select an entry explicitly for libraries shared between multiple programs. Generated labels can point to an emitted instruction at the same address. Rename remains source-based.

### Supported syntax and navigation

- **Syntax highlighting & language configuration** (`.asm`, `.s`, `.lib`, `.sym`):
  - All official 6502 and standard 6510 illegal opcodes, DTV, 65C02 and 45GS02 mnemonics, forced addressing suffixes (`.z`, `.zp`, `.zpx`, `.zpy`, `.a`, `.abs`, `.absx`, `.absy`, `.im`, `.imm`), and inline SMC labels (`lda ptr: #$80`).
  - Preprocessor (`#define`, `#undef`, `#if`/`#elif`/`#else`/`#endif`, `#import`, `#importonce`, `#importif`).
  - Directives including `.segmentout`, `.filemodify`, `.disk`, `.modify`, `.plugin [wasm|exec]`, `.macro`, `.function`, `.pseudocommand`, `.struct`, `.enum`, `.segmentdef`/`.segment`, `.file`, `.pseudopc`, `.encoding`, `.assert`/`.asserterror`, and multi-labels (`!loop:`, `!loop-`, `!loop+`).
  - Built-in C64 VIC-II color constants, `AT_*` / `BF_*` constants, opcode constants (`LDA_IMM`, `JSR_ABS`, ...), and built-ins (`BasicUpstart2`, `LoadSid`, `LoadBinary`, `LoadPicture`).
- **Zero-setup live diagnostics & symbol navigation (bundled WASM)**
  - Bundles `dropkick_wasm.wasm` and `dropkick.mjs` for real-time squiggles as you type — including unsaved buffers, `#import` trees (an included file is checked as a part of the program that imports it), `LoadSid`/`LoadBinary`/`LoadPicture`, and `.wasm` modifier plugins.
  - Hierarchical **Document Outline**, **Go-to-Definition** (symbols, scoped `Ns.label`, multi-labels, and `#import`/`.import`/`Load*` file paths), and **Hover** tooltips enriched with resolved `$xxxx` addresses.

### Assets and disk images

**Create Asset Conversion Recipe** generates assembly for charset inversion, sprite padding, run-length encoding or PRG header removal. **Create Disk Image Recipe** generates an editable D64, G64 or D81 directory from PRGs. **Compare Asset Previews** shows side-by-side previews and estimated compression costs. Use **Preview C64 Asset or Disk** to edit sprite or charset pixels and save a copy.

**Preview C64 Asset or Disk** watches same-size binary changes while the preview is clean and lists consumers from recent WASM builds. Screen previews support character and ink editing. Save a copy before refreshing. Measure RLE runs a verified decoder on the flat 6510 for 1–4096 bytes. Patch paused build requires a matching imported asset and applies all compatible changes after confirmation.

## Run and debug in VICE

[Set the VICE executable path](#optional-tools) first. Open your entry file, set a breakpoint beside an instruction and press **F5**. When execution pauses, press **F10** to step over or **F11** to step into a subroutine.

### Launch and hot reload

- Default `hotReload` mode boots `x64sc` fast via RAM injection (`-autostartprgmode 1 -autostart-warp +autostart-delay-random -moncommands <file>.vs`), and subsequent **Run in VICE** presses hot-reload the newly built `.prg` straight into the already-open VICE window over binary monitor (`0xdd` Autostart) in milliseconds.
- Multiple quick-start entry points: inline **CodeLens** (`Run in VICE | Debug in VICE | Run on U64`) above `BasicUpstart*`/`* = $xxxx`, status bar buttons, editor title buttons, keybindings (`Cmd/Ctrl+Alt+R` / `Cmd/Ctrl+Alt+D`), and Explorer right-click menu on both `.asm` and `.prg` files (`Dropkick: Quick-Start PRG in VICE`).

**Integrated VICE debugger**

You can also use **Cmd/Ctrl+Alt+D** or **Debug in VICE** above the code. For a custom launch or attach session, use `"type": "dropkick-vice"` in `launch.json`.

Dropkick uses VICE’s binary monitor protocol v2 (`-binarymonitor`) to provide these controls.

- **Source breakpoints** in `.asm` files (set on every address that a line emits, also in macros and loops; a line without code uses the next line with code) + **Function/Label breakpoints** (symbol names or `$xxxx` hex addresses).
- Source lines come from the bundled assembler. If it can't make the same program as the CLI, for example because of an `exec` plugin, breakpoints only work on lines with a label.
- **Continue, Pause, Step Over, Step Into, Step Out, Hot-Restart**.
- **Variables** shows live 6510 CPU registers (`PC`, `A`, `X`, `Y`, `SP`, `FL` with decoded `NV-BDIZC` flags, `LIN`, `CYC`, `$00`, `$01` — editable!), key VIC-II & CIA hardware registers (`$d011`–`$d021`, `$dc0d`, `$dd0d`), Program Symbols, Stack (`$0100–$01FF`), and Zero Page (`$0002–$00FF`).
- **Memory View** (`readMemory` / `writeMemory`) and **Disassembly View** (full 6502/6510 official + illegal opcode disassembler with Dropkick symbol labels).
- **Debug Console** expressions & quick commands: symbol names, registers (`A`, `X`, `Y`, `PC`, `LIN`, `CYC`), `$addr`, `*$addr`, `word($addr)`, `m $0400 32`, `d $1000 10`, `b $1000`, `w $d020`, `reset`.

### CPU registers and vectors

When VICE pauses, the current instruction shows a live register summary, for example
`PC $1000  SP $fd  P $a4 N.-..I..  A $80  X $00  Y $03  Raster 42:17`.
The flag positions are `NV-BDIZC`. A letter means set, a dot means clear and the dash
marks the unused bit. Raster shows the line and cycle. Step or edit a register in
**Run and Debug → Variables** to update the display. It clears when execution resumes.

In **Variables → CPU Registers (6510)**, the read-only IRQ/BRK (`$FFFE`),
NMI (`$FFFA`) and RESET (`$FFFC`) rows show the vector targets visible to the
CPU at each stop. With the KERNAL mapped in, these point into ROM. The IRQ, BRK and NMI rows for software hooks
show `$0314`, `$0316` and `$0318` and the conventional KERNAL route when recognized.
Custom ROMs may dispatch differently. VIC-II rows decode pending and enabled sources separately.

Hover over PC or a vector and click its jump icon to open the corresponding
source line. Unmapped targets open a read-only disassembly snapshot. Click
the CPU status bar or the target icon on the debug toolbar to return to the
paused instruction. The Command Palette also offers **Dropkick: Go to Current
Instruction (PC)** and **Go to IRQ/NMI/RESET Vector Target**. Navigation leaves
the CPU paused and the program counter unchanged.

Set `dropkick.vice.registerDisplay` to `both` to keep just the PC and flags beside
the instruction (`PC $1000  P $a4 N.-..I..`) and the full summary in the status bar.
Use `statusBar` for the status bar alone or `off` to hide both displays.
The default `inline` uses the status bar when there is no visible source for the PC.

A dot beside a register marks a change. `N+` means negative became set and `C−` means carry cleared.
Hover the paused line or CPU status bar for old and new values. The raster display includes
measured cycles per single step, crossed lines, cycles left on this line and a running sum (Σ).
**Dropkick: Reset Step Cycle Counter** clears the sum. The counter resets across gaps like
Continue, Step Out or stepping over a JSR because the beam position cannot tell how many
whole frames elapsed. Timing follows the VICE video standard and includes stalls.

### Breakpoints

- **Break on Next IRQ** and **Break on Next NMI** run to the current vector target and check the stacked status for a hardware interrupt. A shared vector is ambiguous. Re-arm after vector changes. **Step Over Interrupt Handler** runs to the saved return PC and SP of a recognized interrupt. **Run to Next Frame** stops on raster line zero. An intervening pause or breakpoint cancels these one-shot commands.
- Breakpoint descriptions include the cause and raster position. Data stops show the most recently sampled CPU byte and the value at the stop. These samples may span several accesses. Where VICE supplies CPU history the debugger can identify the responsible instruction separately from the stopped PC.
- Source and label breakpoints follow RAM visibility on a standard cartridge-free C64. Use an explicit hex address for a ROM breakpoint. The call stack, source display and disassembly respect BASIC, KERNAL, character ROM and I/O overlays.
- Use [VICE monitor conditions](https://vice-emu.sourceforge.io/vice_12.html) such as `A == $01`. Hit counts accept `N` or `==N` for the Nth hit, `>=N` from that hit onward, and `%N` for every Nth hit. Logpoints interpolate `{pc}` and `{hit}`.
- Add a function breakpoint named `raster:123` for a stop at an instruction executing on raster line 123. A line can have multiple stops. Choose a line valid for the emulated machine.
- Use data breakpoints on addresses in Variables to stop on reads, writes or both. Add labels or hex addresses to `dropkick.vice.memoryWatches` for a persistent Memory Watches group.
- Expand VIC-II, CIA or SID in Variables for side-effect-free bus reads. Write-only SID registers cannot report their last written value.

### Call Stack and saved registers

Pause VICE and open **Run and Debug → Call Stack**. The first row shows the paused instruction. Select a caller to open its `JSR` line. Offsets such as `draw +$06` are relative to a nearby code label. A **[macro]** row links to an expansion site and uses no hardware stack space.

- **[stepped]** and **[recorded]** mark calls observed during Step Into or a recorded trace and checked against the live return word. Step Over and Step Out keep observed frames if the expected return PC, SP and saved stack bytes agree. A normal run, a stack reset or an unexpected return discards old evidence.
- Other callers are inferred from stack bytes, live opcodes and call targets. **[possible caller]** marks weaker matches. **[possible IRQ]**, **[possible NMI]** and **[possible BRK]** require a saved status byte and a matching visible vector. A shared vector can give **[possible IRQ/NMI]**.
- **Variables → Stack analysis** shows usage above SP, return sites, interrupt status, and saved A and P values from observed pushes. A matching TXA/PHA or TYA/PHA pair identifies saved X or Y. Check warnings for low stack space or modified return words. Select the paused frame for live CPU registers. The raw stack remains available for manual inspection.

The 6510 mixes return addresses and data on one page. Stack wrapping, custom returns, bank changes, indirect interrupt dispatch, tail jumps and self-modifying code can hide callers or give ambiguous results. A changed return word can be intentional.

### Visual memory map and timing

- **Open Visual Memory Map** shows one byte per pixel. Hover or type a hex address, then double-click or use **Go to source**. Toggle default CPU ROM and I/O, VIC character ROM, free space and changes since the previous successful assembly. Overlapping segments share an address and are marked in red.
  - While debugging, the map follows the active VICE session. **VICE RAM** shows physical RAM, including RAM under ROM and I/O. Choose **VICE CPU** for CPU-visible addresses, including mapped ROM and I/O. Choose **Assembly** to return to the build map.
  - Right-click a byte or choose **Address actions…** to run to the next CPU read or write, toggle a session watch, copy the displayed byte or address, or inspect the last recorded store. The watch and breakpoint use CPU addresses even in physical RAM view. Jumping to a recorded store opens its source without rewinding VICE. Single steps and recorded traces supply store history. A free run or skipped subroutine can include later, unobserved writes.
  - Paused edits refresh the map and hardware views. The first stop sets a baseline. Each subsequent stop highlights changed bytes in yellow. Click an address and its before/after values to inspect it, or use the arrows to browse changes. Brighter blue means a higher byte value.
  - Only visible live maps request memory, with monitor side effects disabled. Comparisons use the last snapshot shown in the same session and bank. A store that leaves a byte unchanged is invisible. CPU view may also show timer, raster or banking changes.
- **Preview C64 Asset or Disk** opens raw sprites (64-byte stride), charsets, screen dumps, bitmaps, Koala pictures, SID metadata and standard D64/G64/D81 directories. **Preview Assembled Memory** uses the assembled 64 KiB address space. Enter hex file offsets or memory addresses in the order shown. For screen previews supply screen RAM, color RAM and charset. Change palette colors, play a sprite sheet at a chosen frame rate, or click a pixel to inspect its location. Assembled previews refresh on successful assembly and link pixels to the containing source block. Disk directories support a hex preview and extraction to a chosen file. A PRG starts with two address bytes.
- **Inspect Live C64 Hardware** reads VICE banks without I/O side effects at each debug stop. It shows VIC addresses, raster IRQ state, sprite positions, CIA timers and SID voice 3 output and envelope. The preview decodes character or bitmap memory and overlays enabled sprites with a fixed PAL origin. Priority is approximate. Raster effects and extended color mode are omitted. Write-only SID voice settings cannot be recovered from bus reads.
- **Selection Timing** follows local calls and immediate X/Y counted loops. The path trace links back to source and marks where a configured budget is exceeded. Data gaps, ambiguous addresses, indirect jumps and unbounded paths can prevent a finite estimate.

## Test and profile

### Running assembly tests

Expand **Dropkick** in the Testing view. The selected entry forms a suite. The editor and CI prefer a configured entry, then main.asm, then individual assembly files below the workspace root. Discovery skips the build directory, node_modules and .git. Passing explicit CI entries replaces discovery. Every entry named in the test file must match this run. The bundled assembler collects executed `.assert` and `.asserterror` checks, including imported files and repeated macro calls. A single-test run assembles the entire entry to retain its context and reports the selected check. Open a failure to jump to the source. Save project settings and refresh after changing targets.

For CI, build the extension once with `npm run build` and run `node /path/to/dropkick-vscode/dist/testRunner.js` from your project. Pass one or more entry paths to override the project default. Set `DROPKICK_PROFILE` to choose a profile. The runner prints JSON with zero-based lines and exits nonzero on errors, failed tests or an empty run. It uses the bundled assembler and does not run external plugins.

Optional `dropkick.tests.json` in the workspace root can add execution checks. For this source

```asm
*=$1000
lda #42
sta $c000
rts
.assert "answer", 6 * 7, 42
```

use this test

```json
{
  "execution": [
    {
      "entry": "main.asm",
      "name": "Store the answer",
      "start": "$1000",
      "stop": "$1005",
      "registers": { "A": 42 },
      "memory": { "$c000": 42 },
      "maxCycles": 6
    }
  ]
}
```

Omit `entry` to apply the case to each suite. Values accept decimal numbers or quoted C64 hex. The cycle limit uses the static worst CPU path from start up to, excluding, stop. Unknown paths fail the budget. A budget alone needs no emulator. Memory or register expectations use a disposable VICE instance by default. Choose the headless backend for CPU-only tests. Set the **user** setting `dropkick.vice.path` in a trusted workspace or `DROPKICK_VICE` in CI to the x64sc executable. VICE tests and debugger replay inject PRG bytes into physical RAM, including RAM beneath I/O. Use CPU writes to initialize hardware registers or color RAM. Tests load the default PRG, set PC to start and break before stop with a ten-second timeout. Initialize registers and RAM in your program or provide initial values in the test file.

### Parameterized routine tests

For a routine labelled multiply containing three ASL instructions followed by a label done on RTS, use this test file.

```json
{
  "version": 1,
  "execution": [{
    "name": "Multiply by eight",
    "backend": "headless",
    "start": "multiply",
    "stop": "done",
    "measuredCycles": 6,
    "cases": [
      { "initial": { "A": 5 }, "registers": { "A": 40 } },
      { "initial": { "A": 2 }, "registers": { "A": 16 } }
    ]
  }]
}
```

- A case replaces the corresponding fields of its parent. Use `initialMemory` and `memory` for starting and expected bytes. Addresses accept symbols, C64 hex or decimal values. Registers are A, X, Y and SP. Unknown properties and unmatched entries are errors.
- `maxCycles` limits the static worst path. `measuredCycles` limits executed cycles. The headless engine runs supported legal NMOS instructions over flat RAM with A/X/Y and RAM initially zero, SP at 255, and no devices, ROM, decimal arithmetic or interrupts. Use VICE for machine-dependent tests. Both runtime backends require a default PRG.
- `timeoutMs` sets the VICE timeout up to 120000 ms. Tracing defaults to 50000 instructions. Set `maxSteps` up to 100000 to override it. On VICE, a measured limit or step limit enables instruction tracing. The JSON output includes executed source locations for traced runs. Set `DROPKICK_JUNIT` to an output file to also generate JUnit XML.
- After building the extension, use `npm run test:vice` with `DROPKICK_VICE` set for a separate integration test of state restoration and profiling.

### Feedback while editing

Enable `dropkick.tests.onSave` in a trusted folder to run affected suites after a quiet 450 ms. The first run discovers dependencies. Enable the machine setting `dropkick.tests.viceOnSave` separately for external execution. Skipped cases count as a partial run. Recent Test Results keeps the last ten suite runs (up to 500 cases each) in workspace storage. Inline deltas compare cases within the same entry, target, profile and emulator configuration. Explain Diagnostic opens the source error and suggested checks side by side. Review timing before adopting a long branch preview.

### Regression checks

In `dropkick.tests.json` use `goldenSha256` for the entire PRG including its load address. Check selected RAM bits with `"snapshots": [{"address":"$c000","bytes":[1,2],"mask":[255,15]}]`. VICE tests can check `"raster":{"minLine":0,"maxLine":311,"frames":0}` and `screenSha256` for the visible indexed pixels returned by [VICE Display Get](https://vice-emu.sourceforge.io/vice_13.html). A failed digest check reports the actual hash.

Use Run with Coverage in VS Code or set `DROPKICK_COVERAGE` to a JSON output path and `DROPKICK_TRENDS` to a JSONL history path in CI. Run `node dist/testRunner.js --propose-baselines` from the project root with the runner path adjusted to your installation. Review `dropkick.baselines.proposed.json` before running with `--accept-baselines`, which replaces `dropkick.baselines.json` and reruns the tests. Proposals still enforce hard limits.

### Performance tests

See [the runnable fixture](test/performance/dropkick.tests.json) and [its baseline](test/performance/dropkick.baselines.json). Add a `performance` object to an execution case, for example

```json
{"baseline":"branch","maxCycles":5,"maxBytes":6,"runs":3,"regressionTolerance":0.02}
```

The version 1 baseline stores named `cycles` and `bytes` under `baselines`. Commit it with the tests. Tolerance applies to baseline comparisons only. The runner compares peak measured cycles across 1–20 runs and the default PRG payload excluding the two load bytes. JSON includes samples, min/max/average, deltas and executed instructions and branch outcomes within the start–stop range. Coverage highlights visited lines in visible editors after a run. Failing expectations retain measured results. Set `DROPKICK_JUNIT` for CI failure locations.

Set `initial.P` to supply 6510 flags. A, X and Y default to zero, SP to $FF and P to $24 (IRQ masked, decimal and carry clear). Injected VICE tests and replays synchronize on raster line 10, cycle 12 without relying on ROM addresses. PAL, NTSC, old NTSC and PAL-N timings are supported. Before loading the PRG and test inputs, Dropkick sets the processor port to $2F/$37 and clears $0002–$03FF. Set all other RAM inputs explicitly.

Use `"backend":"both"` for flat RAM routines. The primary metrics are headless. A separate VICE run checks A/X/Y/SP/PC, the six live status flags, observed memory and instruction path, reporting both cycle counts. An explicit `registers.P` expectation checks N, V, D, I, Z and C on both backends. The stacked break and unused bits are ignored because VICE can preserve them after PLP. Initialize any RAM and flags the routine reads. Machine stalls can affect VICE cycles. The repository workflow publishes results from the performance fixture.

### From a failed test to a VICE session

1. Debug an execution case from Test Explorer. Dropkick checks the PRG digest, loads the program and declared initial memory and registers, pauses at the start and sets a stop breakpoint. Continue or step normally. Rerun the test to evaluate assertions.
2. Save a bookmark before a routine and pause after it. **Create Regression Test from Bookmark** drafts a JSON case from A/X/Y/SP, initial processor flags and a selected RAM range. Review it and add it to `dropkick.tests.json`. Use addresses within the PRG and include all inputs the routine needs. Peripherals, banking and the original raster phase are not restored by this portable fixture.
3. **Save or Compare Paused Screen** uses raw visible indexed pixels (`.idx`). Compare equal-size frames side by side or preview a 320×200 file as a hires bitmap. Cells with more than two colors are reported. The conversion retains the two most frequent colors per cell.
4. **Profile Next Instructions** shows raster occupancy split at line and frame boundaries, routine colors, inferred interrupts, RTI and decoded stores. Hover for measured elapsed cycles and static CPU estimates. Click a span for source. Badlines and sprite DMA are estimates from the initial VIC state. Partial frames are possible. Export a JSONL trace to a new file, or set `DROPKICK_TRACE_DIR` for the runner. The header records the machine and build when available. Each event includes registers, changes, decoded access and source when known. Only the first primary execution of a repeated test is exported.

### Profile a paused session

Use **Profile Next Instructions** to advance up to 20000 instructions in the current session. This changes machine state. The trace stops early at a stopping checkpoint. It measures elapsed raster cycles per instruction, including stalls. The default is PAL (312 × 63). Include `-ntsc` in `dropkick.vice.args` for NTSC (263 × 65). Match the attached machine when attaching. Per-instruction monitor round trips can be slow.

The report shows frequent instructions, routine self cycles, calls, direct and indexed memory hotspots, cycles grouped by starting raster line and frame totals. Edge frames may be partial. Cycle deltas require the same session, build and configuration hash, instruction count and sampled state (registers, RAM, VIC and CIA). Attached sessions without a build have no delta. Hidden device state is outside the comparison. Static timing for visited addresses can differ when a trace ends partway through a loop. Source annotations use the active editor. Click an instruction to navigate. The history view marks register changes with an asterisk. Stack warnings are heuristic, especially around interrupts and hand-crafted returns.

**Record Step** saves a local VICE snapshot before advancing one instruction. **Reverse Recorded Step** restores the latest such snapshot. Up to 32 recorded steps are available on a local launch. Continuing normally or starting a profile clears this undo history. Snapshots exclude disks and external effects. **Compare RAM Snapshots** compares underlying RAM with the previous capture and highlights differences from the active assembly. Use the same build when checking self-modifying code.

Add a function breakpoint like `write:$d020` or `write:$dc04` to stop on VIC-II or CIA writes. Use the existing VICE conditions for filtering. Add `colors[16]` or `$0400[40]` to `dropkick.vice.memoryWatches` to inspect up to 256 consecutive bytes.

The frame selector compares cycles attributed to instruction start lines. Click the raster or the nested call chart to navigate. Gold and purple indicate estimated badlines and sprite DMA using the VIC state at capture start. Red marks possible interrupt entry inferred from stack movement. These are heuristics. Frame edges may be incomplete. The call chart shows the first eight nesting levels. The budget uses `dropkick.timing.budget` per captured frame.

**Patch Paused VICE from Open Sources** reassembles the default PRG of a local launch. Edit constants or instructions without changing the layout. It checks changed RAM bytes, refuses protected ranges, overlapping blocks and the current three-byte PC window, verifies writes and refreshes breakpoints. **Undo Last VICE Patch** restores the last patch if the affected bytes still match. This edits RAM only. Restart for relocation, disk changes or changes to running data. You can also edit individual memory watches in Variables.

**Inspect Live C64 Hardware** compares consecutive stops. Select CPU, VIC, Sprites, CIA, SID or History, or select a 4 KiB block in the CPU/VIC strips. History and inferred SID writes use recent captured instructions. CIA masks and unobserved write-only registers cannot be read back.

Profile Next Instructions ranks indexed reads and taken branches by observed page crossings. Select a hot instruction to inspect its source. Check padding, fixed addresses and cycle budgets before moving data. The estimates exclude VIC stalls.

### Portable project kit

Run **Export Portable Project Kit and CI** in a trusted workspace or `node /path/to/dist/testRunner.js --init-ci`. Review the generated `.dropkick` tools, `dropkick.studio.json` and `.github/workflows/dropkick.yml` before committing them. Existing files are preserved. The editor warns about a version mismatch. **Update Portable Project Kit** refreshes the generated tools and required version, preserving presets and the workflow. The standalone runner enforces an exact version match. The kit uses Node.js 22 in CI. New workflows detect emulator cases with `--needs-vice` and install VICE on macOS runners. Existing workflows are preserved. For manual runs set `DROPKICK_VICE` to the x64sc path.

```json
{
  "version": 1,
  "requires": "0.1.2 / analysis 5",
  "default": "dev",
  "presets": {
    "dev": {"video": "PAL", "stopOnEntry": true, "budget": 19656},
    "release": {"profile": "release", "target": "game", "video": "NTSC"}
  }
}
```

Profiles and targets refer to `dropkick.json`. Explicit overrides take priority. **Select Studio Preset** clears those overrides. Use `node .dropkick/dist/testRunner.js --doctor` to inspect the effective configuration, then `node .dropkick/dist/testRunner.js --preset dev`. Set `DROPKICK_TRENDS` to append performance samples locally. The generated workflow uploads each run's reports as artifacts.

## Configuration

| Setting | Default | Description |
|---|---|---|
| `dropkick.executablePath` | `""` | Path to native `dropkick` CLI, relative to the workspace or absolute (auto-detected if empty; falls back to WASM, with a warning if the path is wrong). |
| `dropkick.inlayHints.addresses` | `false` | Show logical instruction addresses. |
| `dropkick.inlayHints.machineCode` | `false` | Show emitted instruction bytes. |
| `dropkick.inlayHints.cycles` | `false` | Show estimated CPU cycles. |
| `dropkick.languageServer.path` | `""` | Optional native server executable. Reload the window after changing this setting. |
| `dropkick.preferWasmBuild` | `false` | Always use bundled WASM for builds. |
| `dropkick.entryFile` | `""` | Entry `.asm` file for multi-file projects (defaults to active editor). The Explorer context menu always uses the selected file. |
| `dropkick.outputDir` | `"build"` | Output directory for `.prg`, `.vs`, and `.sym`. |
| `dropkick.strictKickass` | `false` | Apply Dropkick’s KickAssembler 5.25 compatibility checks in the editor and both build backends. |
| `dropkick.seed` | `null` | Reproduce `random()` and `shuffle()`. Quote large signed 64-bit integers to preserve precision. |
| `dropkick.cmdLineVars` | `{}` | String values for `cmdLineVars`. For example, `{"version":"7"}` passes `:version=7`. |
| `dropkick.defines` | `[]` | Preprocessor `-define` symbols. |
| `dropkick.libDirs` | `[]` | Library search directories (`-libdir`). |
| `dropkick.plugins` | `[]` | Modifier plugin specs (`-plugin`). |
| `dropkick.allowExecPlugins` | `false` | Pass `--allow-exec-plugins` to native CLI. |
| `dropkick.vice.path` | `""` | Path to VICE `x64sc` (auto-detected if empty). |
| `dropkick.vice.args` | `[]` | Extra arguments passed to `x64sc`. |
| `dropkick.vice.quickStartMode` | `"hotReload"` | `"hotReload"`, `"inject"`, `"disk"`, `"virtualfs"`, or `"plain"`. |
| `dropkick.vice.reuseWindow` | `true` | Close previous managed VICE window before opening a new one. |
| `dropkick.u64.host` | `""` | Ultimate 64 hostname/IP (falls back to `$U64_HOST`). |
| `dropkick.u64.timeoutMs` | `5000` | HTTP request timeout for Ultimate 64 REST calls. |
| `dropkick.codeLens.enabled` | `true` | Show inline Run/Debug/U64 CodeLens actions in `.asm` files. |

### Ultimate 64 deployment

**Deploy to Ultimate 64** (`Cmd/Ctrl+Alt+U`) builds and posts the `.prg` directly to `POST http://<host>/v1/runners:run_prg` (plus `load_prg` and `PUT /v1/machine:reset`) with optional `X-Password` stored securely in VS Code `SecretStorage`.

Set or clear the Ultimate 64 network password with **Dropkick: Set Ultimate 64 Password** / **Dropkick: Clear Ultimate 64 Password** (stored in VS Code `SecretStorage`, never in `settings.json`). Each password belongs to one address and is only sent there. `$U64_PASSWORD` is used for `$U64_HOST` and for a host in your user settings, but not for one that a project sets.

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

Run `DROPKICK_TEST_CLI=/path/to/dropkick npm test` to compare native and bundled outputs.

To update the vendored WASM module from a local `p-a/dropkick` checkout (default: `../kickassembler/native`, or set `DROPKICK_DIR`):

```sh
npm run sync-dropkick -- /path/to/dropkick
```

`npm run package` creates a `.vsix` file. It uses `npx` to get `@vscode/vsce`.

The sync script rebuilds WASM and writes the native Git tree ID to `vendor/SOURCE`. Stage native changes first. Push the matching native tree before extension CI runs. CI builds the pinned native CLI and language server for pushes to `main` and same-repository pull requests. Fork and Dependabot pull requests run the bundled engine only.

For private checkout, register a dedicated **read-only** SSH deploy key on `p-a/dropkick` and store its private half in the `DROPKICK_READ_KEY` Actions secret on `p-a/dropkick-vscode`. To rotate it, add the replacement key, update the secret, verify the native CI steps, then remove the old deploy key.

Run `code --extensionDevelopmentPath="$PWD"` to try the extension in an Extension Development Host.

### Extension host checks

Set `VSCODE_BIN` to the editor executable and `DROPKICK_LSP` to the matching native language server. Run `npm run test:host`. The suite creates disposable workspaces and user profiles, checks Restricted Mode and the bundled backend. If the native server is specified it also checks that backend and fails on unexpected fallback. CI uses Xvfb on Linux.

Run `npm run benchmark` to check warm p95 editor queries, cancellation and small and multi-file builds against CI budgets.

### Release packaging

Maintainers can push a version tag such as v1.2.3 after the pinned native tree is available. The release workflow packages the matching executables in each platform VSIX and generates notes and checksums. The default `npm run package` always produces a WASM-only development build, even if a previous release left native tools in the checkout. You can configure native paths manually. Older Studio manifests that specify only the product and analysis version continue to work with matching releases. New kits also pin the exact engine fingerprint. Automatic CLI discovery requires the matching fingerprint. To use an older CLI explicitly, set dropkick.executablePath.

## Acknowledgments

Thank you to Mads Nielsen for creating [KickAssembler](https://theweb.dk/KickAssembler/) and popularizing the assembly and scripting syntax that Dropkick supports.

Dropkick and this VS Code extension are independent projects. They are not affiliated with or endorsed by Mads Nielsen or KickAssembler.
