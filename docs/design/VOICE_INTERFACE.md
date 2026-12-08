# Jarvis Voice Interface

## Status

Proposed architecture and delivery scope. Kokoro ONNX with the `bm_lewis` voice is selected for prototype speech synthesis; wake-word and transcription adapters remain undecided.

## Goal

Add an optional, foreground voice mode to the Jarvis PWA. A microphone control is available on every route and defaults to muted. After the user explicitly arms it, Jarvis listens for its name, accepts one request, performs or proposes a semantic Jarvis action, and answers in text and optionally speech.

The interface agent should be able to:

- Explain registered repository and task state.
- Navigate to a repository, conversation, or repository view.
- Start an agent task in a named repository.
- Open and continue an existing conversation.
- Report task progress, completion, failure, and requests for input.

Voice is an input and presentation adapter. It is not a second task system, an authority mechanism, or arbitrary browser automation.

## Experience

The global microphone has these states:

```text
muted -> armed -> capturing -> thinking -> speaking -> armed
                   |             |           |
                   +---------- error --------+
```

- **Muted:** no microphone track exists. This is the default after load.
- **Armed:** local wake detection is active while the page is visible.
- **Capturing:** the wake phrase was detected and the command is being transcribed.
- **Thinking:** the transcript is visible while Jarvis resolves the request.
- **Speaking:** text remains visible while an answer is played. Muting or speaking the wake phrase interrupts playback.
- **Error:** permission, transcription, controller, or playback failure is visible and recoverable.

Speech that does not address `Jarvis` produces no response. Activation gets a visual pulse or short non-verbal cue, not a spoken acknowledgement. Jarvis does not speak unsolicited updates. A request such as "Jarvis, tell me when that task finishes" may authorize one later spoken notification while the PWA remains foregrounded.

The existing sigil can reflect the state without becoming the only status signal. A compact transcript/result surface provides the accessible text equivalent, confirmation controls, and recovery from speech errors.

## Recommendation

Build two deep modules with a versioned typed contract between them.

```mermaid
flowchart LR
  Mic[Microphone] --> Voice[Web Voice Experience]
  Voice --> Wake[Local wake adapter]
  Voice --> STT[Transcription adapter]
  Voice --> API[Interface-agent contract]
  API --> Controller[Server Interface Agent]
  Controller --> Facts[Jarvis query/action registry]
  Facts --> Store[Store, Git, TaskManager]
  Controller --> Model[Inference adapter]
  Model --> Worker[VS Code worker]
  Controller --> Audit[(SQLite audit)]
  API --> Nav[React Router adapter]
  API --> TTS[Speech synthesis adapter]
```

### Web Voice Experience

Mount this module once inside `BrowserRouter`, above the route switch in `apps/web/src/App.tsx`. The current dashboard header is not global, so placing the control only in `Dashboard` would make voice disappear during the workflows it controls.

Its small interface should resemble:

```ts
interface VoiceExperience {
  setEnabled(enabled: boolean): Promise<void>;
  getSnapshot(): VoiceSnapshot;
  subscribe(listener: (snapshot: VoiceSnapshot) => void): () => void;
  decide(confirmationId: string, decision: 'confirm' | 'reject'): Promise<void>;
}
```

The implementation hides microphone ownership, wake detection, utterance capture, transcription, audio playback, interruption, tab visibility, and a same-origin single-tab microphone lease.

It sends semantic view context rather than DOM data:

```ts
interface ViewContext {
  route: 'dashboard' | 'repository' | 'history' | 'settings' | 'system';
  repositoryId?: string;
  taskId?: string;
  repositoryView?: 'agent' | 'changes' | 'terminal' | 'preview';
}
```

Navigation results are typed destinations. They never contain selectors, coordinates, scripts, or instructions to click elements. Repository views should move from local-only tab state in `RepositoryDetail.tsx` to a URL parameter so spoken, linked, and restored navigation share one interface.

### Server Interface Agent

This module owns interpretation, grounding, policy, confirmation, execution, idempotency, and audit. Its external seam is modality-neutral so typed input and a future XR client can use the same behavior.

```ts
interface InterfaceAgent {
  turn(input: AgentTurn): Promise<AgentOutcome>;
  decide(input: ConfirmationDecision): Promise<AgentOutcome>;
}

interface AgentTurn {
  sessionId: string;
  turnId: string;
  text: string;
  view: ViewContext;
}

type AgentOutcome =
  | { kind: 'answer'; text: string }
  | { kind: 'navigate'; text: string; destination: NavigationDestination }
  | { kind: 'confirmation'; text: string; confirmationId: string }
  | { kind: 'activity'; text: string; taskId: string }
  | { kind: 'clarification'; text: string }
  | { kind: 'error'; text: string; code: string };
```

The model is an untrusted planner. It may select only registered queries, actions, and destinations with schema-validated arguments. The server resolves names to IDs and reads current state before execution.

Initial registry:

| Capability | Execution | Confirmation |
| --- | --- | --- |
| List/find repositories | Store | No |
| Read branch, dirty state, ahead/behind | Existing Git functions | No |
| List/find tasks and latest activity | Store | No |
| Navigate to a route, repository, task, or view | Client effect | No |
| Start a repository task | `TaskManager.create` | Yes |
| Continue a conversation | `TaskManager.followUp` | Yes |
| Stop a task | `TaskManager.stop` | Yes |
| Answer an agent question or approval | Existing message endpoint | Explicit proposal; never inferred |

Pull, deployment control, terminal input, repository deletion, commits, pushes, and pull-request creation are outside the first release. Each needs its own capability and confirmation policy before exposure.

### Inference

Do not submit interface requests as ordinary coding tasks. That would mix control conversations with repository work history and expose file-write and command tools unnecessarily.

The first slice can use a deterministic intent parser for the listed capabilities. General conversation should later use a distinct worker `interface-turn` protocol. That turn exposes Jarvis capability descriptors, not `WORKER_TOOLS`. Model tool calls return to the server for validation and execution, and tool results return to the worker until it produces the final answer.

This keeps Copilot authentication in VS Code while preserving the Fastify server as the authority for Jarvis state and actions.

## Speech Pipeline

### Wake Detection

Wake detection should run locally in an `AudioWorklet` or a maintained browser WASM adapter. Keep a short in-memory pre-roll so "Jarvis, show planner status" does not lose its first words. Audio before activation is never uploaded or persisted.

Browser speech recognition is acceptable for a disposable spike, but not as the final wake implementation: ambient audio may leave the device before the wake phrase is known, behavior varies by browser, and continuous sessions are fragile. Background listening is not a PWA guarantee. Hiding the page, locking the device, losing focus for an extended period, or muting must stop microphone tracks.

### Transcription

After activation, send only the bounded command audio to a transcription adapter. Keep provider credentials on the server. The adapter returns text, confidence, locale, and timing; low-confidence repository or task names require clarification.

Evaluate transcription adapters on the actual desktop and phone targets for:

- Proper nouns from registered repositories.
- End-to-end latency and streaming partials.
- Browser codec support.
- Data retention and opt-out terms.
- Local/offline operation and hardware cost.

### Voice

Do not clone or directly imitate Paul Bettany or train from recordings of him. Commission or license an original voice with the desired non-identifying qualities: cultivated British English, calm resonant baritone, precise diction, restrained pacing, dry warmth, and low theatricality.

Use the Apache-2.0 Kokoro model through a local ONNX synthesis adapter with the British male `bm_lewis` voice. Start with a speech speed of `0.95` and tune it against short status replies before fixing the default. Browser `speechSynthesis` remains an optional lower-quality fallback. The voice profile is allowlisted configuration, not a client-supplied provider voice ID. Spoken text must always have a visible equivalent.

## Safety And Privacy

- Saying `Jarvis` activates input; it does not authenticate the speaker.
- Muted means no live media track, not merely ignored samples.
- A hidden page stops capture and playback. Re-arming requires an explicit foreground gesture when the browser requires it.
- Raw ambient audio is never sent or stored. Activated command audio is discarded after transcription by default.
- Read and navigation actions can run immediately. Mutations use expiring, single-use confirmations bound to the session, resolved IDs, normalized arguments, and current state.
- Audit persistence happens before a mutation. Duplicate `turnId` and confirmation submissions return the existing result.
- A stale confirmation is rejected and regenerated after state is reread.
- Agent requests for input and approval are reported but never answered automatically.
- Current Jarvis endpoints have no application authentication and rely on localhost/private Tailnet deployment. Voice work must not widen that trust boundary. Add scoped client authentication before exposing speech or action endpoints beyond the current trusted deployment.

## Delivery Plan

### 0. Device Spikes

- Test microphone lifecycle on supported desktop browsers and installed iOS/Android PWA targets.
- Compare one local wake adapter and one transcription adapter; benchmark Kokoro `bm_lewis` synthesis on the Jarvis host and target browsers.
- Record latency, battery use, proper-name accuracy, interruption behavior, and privacy constraints.

Exit: one supported browser/device matrix and explicit vendor choices. No production dependency is selected from a desktop-only demo.

### 1. Text-First Controller

- Add the interface-agent contract, deterministic intent parser, typed capability registry, confirmation records, and audit events.
- Support repository state, task status, navigation, task start, and follow-up.
- Add a typed command box available only behind a development flag.

Exit: every target capability works without a microphone, has server tests, and cannot emit arbitrary UI or task operations.

### 2. Global Voice Shell

- Introduce the app shell, top-right muted microphone, transcript/result surface, permission flow, and state machine.
- Make repository tabs URL-addressable and implement the React Router navigation adapter.
- Add fake wake, transcription, and synthesis adapters for deterministic web tests.

Exit: mocked speech drives all target workflows across route changes, and muting/backgrounding releases the microphone.

### 3. Real Speech

- Integrate local wake detection, post-wake transcription, original licensed synthesis, barge-in, and text fallback.
- Add server configuration without exposing provider credentials to the PWA.
- Validate desktop and phone behavior with Playwright plus physical-device smoke tests.

Exit: speech without `Jarvis` is ignored locally; each addressed acceptance phrase works reliably on the supported matrix.

### 4. Copilot Interface Turns

- Extend the worker protocol with a separate control turn and server-executed Jarvis tools.
- Add schema validation, bounded repair, cancellation, timeout, and model-unavailable fallback to deterministic commands.
- Persist interface conversation summaries separately from repository task history.

Exit: natural paraphrases and multi-step read questions work without exposing coding tools or bypassing confirmation.

### 5. Status Watches

- Allow an addressed request to create a one-shot watch for a task terminal state or request for input.
- Keep background delivery in existing push notifications; speak only while foregrounded and explicitly authorized.

Exit: watches are visible, cancelable, deduplicated, and never produce surprise background speech.

## Acceptance Scenarios

1. A fresh session shows a muted microphone on every route and owns no microphone track.
2. Clicking the microphone requests permission and clearly enters the armed state.
3. Speech without `Jarvis` sends no command audio and produces no spoken response.
4. "Jarvis, open changes for Planner" navigates to the Planner changes view through React Router.
5. "Jarvis, what branch is Planner on, and is it clean?" answers from a fresh server read.
6. "Jarvis, ask an agent in Planner to fix the failing tests" shows the resolved repository and prompt for confirmation, then creates exactly one task.
7. "Jarvis, continue the build conversation and ask it to run the tests" clarifies ambiguity or confirms the resolved task before one follow-up.
8. "Jarvis, what is Planner working on?" reports task state and latest meaningful activity.
9. Muting during playback stops speech and capture immediately. Hiding the page releases the microphone.
10. Unsupported speech, denied permission, and provider failure leave all capabilities available through visible text controls.

## Scope Estimate

The deterministic, foreground MVP through real speech is roughly three medium vertical slices plus device validation. Expect about 3-5 engineer-weeks if a commercial wake/STT/TTS stack works on the target browsers. A local speech stack, robust mobile lifecycle support, or the Copilot control-tool loop can each add several weeks and should be estimated after the spikes.

## Open Decisions

- Which desktop and mobile browsers are release targets?
- Must transcription work offline, or is private server-mediated cloud transcription acceptable?
- Is an access-key-based commercial wake engine acceptable in the PWA?
- Should task dispatch always require a visible tap, or may an explicit "Jarvis, confirm" complete it?
- How long should interface conversation and transcript audit data be retained?
- Is scoped PWA authentication part of this feature or a prerequisite deployment hardening project?
