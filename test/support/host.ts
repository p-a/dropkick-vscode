export { activate } from "../../src/extension";
export { buildDropkickProject, saveDirtyDropkickDocs } from "../../src/builder";
export { getDropkickConfig } from "../../src/config";
export { DropkickWasmHost } from "../../src/wasmHost";
export * as fake from "vscode";

export { Dependencies } from "../../src/dependencies";
export { layout } from "../../src/memoryMap";
export { estimate } from "../../src/timing";
export { analyze } from "../../src/execution";
export * as hardware from "../../src/hardware";

export * as assets from "../../src/assets";
export {inspectMachine} from "../../src/liveHardware";
export * as tools from "../../src/projectTools";
export {summarize} from "../../src/profiler";
export {DebugHistory} from "../../src/debugHistory";
export {review,transform} from "../../src/editing";
export {changes} from "../../src/projectModel";
export {stackIssues} from "../../src/profiler";

export {patchRam} from "../../src/patch";
export {geometry,identity} from "../../src/machineState";
export {artifact,inspectArtifact} from "../../src/artifact";
export {reference,candidates} from "../../src/languageTools";
export {selectionTiming} from "../../src/execution";

export {execute} from "../../src/executionTest";
export {LatestJob,background} from "../../src/jobs";
export {destination} from "../../src/rewind";
export {planMemory,placements} from "../../src/planner";
export {describeBudget,rangeFor} from "../../src/routineBudget";
export {screen} from "../../src/regression";
export {recipe,diskRecipe,compression} from "../../src/assetPipeline";
export {defaults,scan,compareKick,launch} from "../../src/migration";

export {project} from "../../src/projectSession";
export * from "../../src/studioAnalysis";
export * from "../../src/trace";
export * from "../../src/fixtures";
export * from "../../src/assetTools";

export * from "../../src/kit";
export * from "../../src/buildSession";

export {access,indirectPointer,writtenValue} from "../../src/disasm6502";
export {viceBackend} from "../../src/emulator";

export {toDiagnostic} from "../../src/liveChecks";
export {listen} from "../../src/panelMessages";
export {findDropkickCli} from "../../src/builder";


export {editorClient} from "../../src/languageClient";

export {LiveChecks} from "../../src/liveChecks";

export {executionKey} from "../../src/projectSession";

export {engine,accepts} from "../../src/nativeReport";
export {installPair} from "../../src/install";
export {contextualActions} from "../../src/sidebar";

export {summarize as summarizeOutcome,affected,explainIssue} from "../../src/feedback";
export {opportunities} from "../../src/optimization";
export {ImportCache} from "../../src/wasmHost";
export {near,policy} from "../../src/compatibility";
export {registerTests} from "../../src/testing";
export {inspectReport,OutputIntegrityError} from "../../src/nativeReport";
export { cpuChanges, cpuText, registerCpuDisplay } from "../../src/cpuDisplay";
export { LiveMemory } from "../../src/liveMemory";
export { readBank } from "../../src/machineState";
export * as stack from "../../src/callStack";
export { StackHistory } from "../../src/stackHistory";
export * as cpuNavigation from "../../src/cpuNavigation";

export { StepClock } from "../../src/stepClock";
export { historyRows, explainHit } from "../../src/stopDetails";
