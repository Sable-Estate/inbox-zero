import {
  createEngineClaim,
  type EngineClaimSubject,
} from "@/utils/engine/claim";
import { requireEngineConfig, type EngineConfig } from "@/utils/engine/config";
import type {
  EngineSharedItem,
  EngineSubject,
  EngineSubjectDetail,
  AddressBookListing,
  AddressBookPageRequest,
  AddressBookPageResponse,
  ContactLinkRequest,
  ContactLinkResponse,
  ContactsRequest,
  ContactsResponse,
  EngineContact,
  DecisionResponse,
  ItemSuggestionsResponse,
  ProjectRefusalRequest,
  SamePersonDecisionRequest,
  LinkedinDecisionRequest,
  OpenItemDecisionRequest,
  OpenItemsRequest,
  OpenItemsResponse,
  TimelineRequest,
  TimelineResponse,
  FeedHealthResponse,
  IngestRequest,
  IngestResponse,
  ProjectKind,
  ReconcileRequest,
  ReconcileResponse,
  SearchRequest,
  SearchResponse,
  EngineTag,
  TagItemsResponse,
  TagKind,
  TagReadResponse,
  TagTargets,
} from "@/utils/engine/types";
import type {
  AnswerQuestionRequest,
  CreateQuestionRequest,
  CreateQuestionResponse,
  DeleteQuestionResponse,
  EngineQuestion,
  QuestionScoreResponse,
  SearchQuestionsRequest,
  SearchQuestionsResponse,
} from "@/utils/engine/question-schemas";
import type {
  ClaimStepResponse,
  ReportWorkflowRunBody,
  ReportWorkflowRunResponse,
  StartWorkflowRunBody,
  StartWorkflowRunResponse,
  Workflow,
  WorkflowFile,
  WorkflowListResponse,
  WorkflowRestoreBody,
  WorkflowRunsResponse,
  WorkflowSaveBody,
  WorkflowVersionsResponse,
} from "@/utils/engine/workflow-types";

const DEFAULT_TIMEOUT_MS = 15_000;
const INGEST_TIMEOUT_MS = 60_000;

// Carries only the status and the engine's error code: never keys, claims,
// titles or addresses, so it is safe to log and to show.
export class EngineHttpError extends Error {
  readonly status: number;
  readonly code: string;
  // The property a 400 refused, when the engine names it.
  readonly field: string | undefined;

  constructor(status: number, code: string, field?: string) {
    super(`engine answered ${status} ${code}`);
    this.name = "EngineHttpError";
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

// status 0 means no answer at all: a network failure or the time limit.
export function ingest(request: IngestRequest) {
  return call<IngestResponse>({
    method: "POST",
    path: "/v1/ingest",
    body: request,
    timeoutMs: INGEST_TIMEOUT_MS,
  });
}

export function reconcile(
  subject: EngineClaimSubject,
  request: ReconcileRequest,
) {
  return call<ReconcileResponse>({
    method: "POST",
    path: "/v1/reconcile",
    body: request,
    subject,
  });
}

export function search(
  subject: EngineClaimSubject,
  request: SearchRequest,
  options?: { signal?: AbortSignal; timeoutMs?: number },
) {
  return call<SearchResponse>({
    method: "POST",
    path: "/v1/search",
    body: request,
    subject,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: options?.signal,
  });
}

export function removeConnection(
  subject: EngineClaimSubject,
  connectionId: string,
) {
  return call<{ hidden: true }>({
    method: "DELETE",
    path: `/v1/connections/${encodeURIComponent(connectionId)}`,
    subject,
  });
}

export function removePerson(subject: EngineClaimSubject) {
  return call<{ hidden: true }>({
    method: "DELETE",
    path: `/v1/people/${encodeURIComponent(subject.personId)}`,
    subject,
  });
}

export function feedHealth(subject: EngineClaimSubject) {
  return call<FeedHealthResponse>({
    method: "GET",
    path: "/v1/health/feeds",
    subject,
  });
}

export function sendAddressBookPage(
  subject: EngineClaimSubject,
  request: AddressBookPageRequest,
) {
  return call<AddressBookPageResponse>({
    method: "POST",
    path: "/v1/address-books",
    body: request,
    subject,
  });
}

export function listAddressBooks(subject: EngineClaimSubject) {
  return call<AddressBookListing>({
    method: "GET",
    path: "/v1/address-books",
    subject,
  });
}

export function sendContactLinks(
  subject: EngineClaimSubject,
  request: ContactLinkRequest,
) {
  return call<ContactLinkResponse>({
    method: "POST",
    path: "/v1/contact-links",
    body: request,
    subject,
  });
}

export function findContacts(
  subject: EngineClaimSubject,
  request: ContactsRequest,
  options?: { signal?: AbortSignal; timeoutMs?: number },
) {
  return call<ContactsResponse>({
    method: "POST",
    path: "/v1/contacts",
    body: request,
    subject,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: options?.signal,
  });
}

export function readTimeline(
  subject: EngineClaimSubject,
  request: TimelineRequest,
  options?: { signal?: AbortSignal; timeoutMs?: number },
) {
  return call<TimelineResponse>({
    method: "POST",
    path: "/v1/timeline",
    body: request,
    subject,
    timeoutMs: options?.timeoutMs,
    signal: options?.signal,
  });
}

export function getContact(
  subject: EngineClaimSubject,
  contactId: string,
  options?: { signal?: AbortSignal },
) {
  return call<EngineContact>({
    method: "GET",
    path: `/v1/contacts/${encodeURIComponent(contactId)}`,
    subject,
    signal: options?.signal,
  });
}

// Always the id the contact call just returned: after a join the engine
// compares the id literally and an old one gives an empty list.
export function listOpenItems(
  subject: EngineClaimSubject,
  request: OpenItemsRequest,
  options?: { signal?: AbortSignal },
) {
  return call<OpenItemsResponse>({
    method: "POST",
    path: "/v1/open-items",
    body: request,
    subject,
    signal: options?.signal,
  });
}

export function sendOpenItemDecision(
  subject: EngineClaimSubject,
  request: OpenItemDecisionRequest,
) {
  return call<DecisionResponse>({
    method: "POST",
    path: "/v1/decisions",
    body: request,
    subject,
  });
}

export function sendLinkedinDecision(
  subject: EngineClaimSubject,
  request: LinkedinDecisionRequest,
) {
  return call<DecisionResponse>({
    method: "POST",
    path: "/v1/decisions",
    body: request,
    subject,
  });
}

export function sendSamePersonDecision(
  subject: EngineClaimSubject,
  request: SamePersonDecisionRequest,
) {
  return call<DecisionResponse>({
    method: "POST",
    path: "/v1/decisions",
    body: request,
    subject,
  });
}

export function refuseProjectSuggestion(
  subject: EngineClaimSubject,
  request: ProjectRefusalRequest,
  timeoutMs?: number,
) {
  return call<DecisionResponse>({
    method: "POST",
    path: "/v1/decisions",
    body: request,
    subject,
    timeoutMs,
  });
}

// What the engine suggests for these items: a tag, or a project to add them
// to. Items the person can't see are left out without an error.
export function itemSuggestions(
  subject: EngineClaimSubject,
  items: { connection_id: string; item_id: string }[],
  options?: { signal?: AbortSignal },
) {
  return call<ItemSuggestionsResponse>({
    method: "POST",
    path: "/v1/item-suggestions",
    body: { items },
    subject,
    signal: options?.signal,
  });
}

export function listTags(subject: EngineClaimSubject) {
  return call<{ tags: EngineTag[] }>({
    method: "GET",
    path: "/v1/tags",
    subject,
  });
}

export function createTag(
  subject: EngineClaimSubject,
  body: { name: string; kind: TagKind },
) {
  return call<EngineTag>({ method: "POST", path: "/v1/tags", body, subject });
}

export function renameTag(
  subject: EngineClaimSubject,
  tagId: string,
  name: string,
) {
  return call<EngineTag>({
    method: "POST",
    path: `/v1/tags/${encodeURIComponent(tagId)}`,
    body: { name },
    subject,
  });
}

export function deleteTag(subject: EngineClaimSubject, tagId: string) {
  return call<{ removed: true }>({
    method: "DELETE",
    path: `/v1/tags/${encodeURIComponent(tagId)}`,
    subject,
  });
}

export function readTags(subject: EngineClaimSubject, body: TagTargets) {
  return call<TagReadResponse>({
    method: "POST",
    path: "/v1/tags/read",
    body,
    subject,
  });
}

export function putTagOn(
  subject: EngineClaimSubject,
  tagId: string,
  body: TagTargets & { suggested?: boolean },
) {
  return call<TagItemsResponse>({
    method: "POST",
    path: `/v1/tags/${encodeURIComponent(tagId)}/items`,
    body,
    subject,
  });
}

export function takeTagOff(
  subject: EngineClaimSubject,
  tagId: string,
  body: TagTargets,
) {
  return call<TagItemsResponse>({
    method: "POST",
    path: `/v1/tags/${encodeURIComponent(tagId)}/items/remove`,
    body,
    subject,
  });
}

// One click that refuses or accepts a suggested tag. The answer carries the
// decision's id, which is what undoes it (a plain take-off would not: the
// engine keeps it as a refusal that nothing puts on again as suggested).
export function decideTagSuggestion(
  subject: EngineClaimSubject,
  tagId: string,
  action: "refuse" | "accept",
  body: TagTargets,
  timeoutMs?: number,
) {
  return call<{ decision: { id: string } }>({
    method: "POST",
    path: "/v1/decisions",
    body: { kind: "tag", action, tag_id: tagId, ...body },
    subject,
    timeoutMs,
  });
}

export function undoDecision(subject: EngineClaimSubject, decisionId: string) {
  return call<{ undone: true }>({
    method: "POST",
    path: `/v1/decisions/${encodeURIComponent(decisionId)}/undo`,
    body: {},
    subject,
  });
}

const subjectPath = (id: string) => `/v1/subjects/${encodeURIComponent(id)}`;

export function createSubject(
  subject: EngineClaimSubject,
  body: { name: string; type: ProjectKind },
) {
  return call<EngineSubject>({
    method: "POST",
    path: "/v1/subjects",
    body,
    subject,
  });
}

export function listSubjects(
  subject: EngineClaimSubject,
  options?: { signal?: AbortSignal },
) {
  return call<{ subjects: EngineSubject[] }>({
    method: "GET",
    path: "/v1/subjects",
    subject,
    signal: options?.signal,
  });
}

export function getSubject(
  subject: EngineClaimSubject,
  id: string,
  options?: { signal?: AbortSignal },
) {
  return call<EngineSubjectDetail>({
    method: "GET",
    path: subjectPath(id),
    subject,
    signal: options?.signal,
  });
}

export function updateSubject(
  subject: EngineClaimSubject,
  id: string,
  body: { name?: string; archived?: boolean; owner_id?: string },
) {
  return call<EngineSubject>({
    method: "POST",
    path: subjectPath(id),
    body,
    subject,
  });
}

export function deleteSubject(subject: EngineClaimSubject, id: string) {
  return call<{ removed: true }>({
    method: "DELETE",
    path: subjectPath(id),
    subject,
  });
}

export function addSubjectMember(
  subject: EngineClaimSubject,
  id: string,
  personId: string,
) {
  return call<{ added: true }>({
    method: "POST",
    path: `${subjectPath(id)}/members`,
    body: { person_id: personId },
    subject,
  });
}

export function removeSubjectMember(
  subject: EngineClaimSubject,
  id: string,
  personId: string,
) {
  return call<{ removed: true }>({
    method: "DELETE",
    path: `${subjectPath(id)}/members/${encodeURIComponent(personId)}`,
    subject,
  });
}

// Repeating the same share gives back the same share id.
export function createShare(
  subject: EngineClaimSubject,
  id: string,
  body: { connection_id: string; item_id: string },
) {
  return call<EngineSharedItem>({
    method: "POST",
    path: `${subjectPath(id)}/shares`,
    body,
    subject,
  });
}

export function sharesMine(subject: EngineClaimSubject) {
  return call<{ copies: EngineSharedItem[]; live_refs: EngineSharedItem[] }>({
    method: "GET",
    path: "/v1/shares/mine",
    subject,
  });
}

export function removeShare(subject: EngineClaimSubject, shareId: string) {
  return call<{ removed: true }>({
    method: "DELETE",
    path: `/v1/shares/${encodeURIComponent(shareId)}`,
    subject,
  });
}

// Service only: no claim is sent.
export function personLeft(personId: string, orgId: string) {
  return call<{ hidden: true }>({
    method: "POST",
    path: `/v1/people/${encodeURIComponent(personId)}/left`,
    body: { org_id: orgId },
  });
}

export function removedCopies() {
  return call<{ share_ids: string[]; output_ids?: string[] }>({
    method: "GET",
    path: "/v1/copies/removed",
  });
}

export function confirmRemovedCopies(shareIds: string[]) {
  return call<{ confirmed: true }>({
    method: "POST",
    path: "/v1/copies/removed/confirm",
    body: { share_ids: shareIds },
  });
}

export function listWorkflows(subject: EngineClaimSubject) {
  return call<WorkflowListResponse>({
    method: "GET",
    path: "/v1/workflows",
    subject,
  });
}

export function readWorkflow(subject: EngineClaimSubject, id: string) {
  return call<Workflow>({
    method: "GET",
    path: workflowPath(id),
    subject,
  });
}

// With an id the body also says `from`, the version that was edited.
export function saveWorkflow(
  subject: EngineClaimSubject,
  body: WorkflowSaveBody,
  id?: string,
) {
  return call<Workflow>({
    method: "POST",
    path: id ? workflowPath(id) : "/v1/workflows",
    body,
    subject,
  });
}

export function deleteWorkflow(subject: EngineClaimSubject, id: string) {
  return call<{ removed: true }>({
    method: "DELETE",
    path: workflowPath(id),
    subject,
  });
}

export function listWorkflowVersions(subject: EngineClaimSubject, id: string) {
  return call<WorkflowVersionsResponse>({
    method: "GET",
    path: `${workflowPath(id)}/versions`,
    subject,
  });
}

export function restoreWorkflow(
  subject: EngineClaimSubject,
  id: string,
  body: WorkflowRestoreBody,
) {
  return call<Workflow>({
    method: "POST",
    path: `${workflowPath(id)}/restore`,
    body,
    subject,
  });
}

export function switchWorkflow(
  subject: EngineClaimSubject,
  id: string,
  on: boolean,
) {
  return call<Workflow>({
    method: "POST",
    path: `${workflowPath(id)}/${on ? "on" : "off"}`,
    body: {},
    subject,
  });
}

export function confirmWorkflow(
  subject: EngineClaimSubject,
  id: string,
  outgoingHash: string,
) {
  return call<Workflow>({
    method: "POST",
    path: `${workflowPath(id)}/confirm`,
    body: { outgoing_hash: outgoingHash },
    subject,
  });
}

export function shareWorkflow(
  subject: EngineClaimSubject,
  id: string,
  shared: boolean,
) {
  return call<Workflow>({
    method: "POST",
    path: `${workflowPath(id)}/${shared ? "share" : "unshare"}`,
    body: {},
    subject,
  });
}

export function readWorkflowFile(subject: EngineClaimSubject, id: string) {
  return call<WorkflowFile>({
    method: "GET",
    path: `${workflowPath(id)}/file`,
    subject,
  });
}

export function listWorkflowRuns(
  subject: EngineClaimSubject,
  id: string,
  before?: string | null,
) {
  return call<WorkflowRunsResponse>({
    method: "POST",
    path: `${workflowPath(id)}/runs/list`,
    body: before ? { before } : {},
    subject,
  });
}

function workflowPath(id: string) {
  return `/v1/workflows/${encodeURIComponent(id)}`;
}

export function startWorkflowRun(
  subject: EngineClaimSubject,
  id: string,
  body: StartWorkflowRunBody,
) {
  return call<StartWorkflowRunResponse>({
    method: "POST",
    path: `/v1/workflows/${encodeURIComponent(id)}/runs`,
    body,
    subject,
  });
}

export function claimWorkflowStep(
  subject: EngineClaimSubject,
  runId: string,
  stepId: string,
  claimId: string,
) {
  return call<ClaimStepResponse>({
    method: "POST",
    path: `/v1/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/claim`,
    body: { claim_id: claimId },
    subject,
  });
}

export function reportWorkflowRun(
  subject: EngineClaimSubject,
  runId: string,
  body: ReportWorkflowRunBody,
) {
  return call<ReportWorkflowRunResponse>({
    method: "POST",
    path: `/v1/runs/${encodeURIComponent(runId)}`,
    body,
    subject,
  });
}

export function askQuestion(
  subject: EngineClaimSubject,
  body: CreateQuestionRequest,
) {
  return call<CreateQuestionResponse>({
    method: "POST",
    path: "/v1/questions",
    body,
    subject,
  });
}

export function searchQuestions(
  subject: EngineClaimSubject,
  body: SearchQuestionsRequest,
) {
  return call<SearchQuestionsResponse>({
    method: "POST",
    path: "/v1/questions/search",
    body,
    subject,
  });
}

export function readQuestion(subject: EngineClaimSubject, ref: string) {
  return call<EngineQuestion>({
    method: "GET",
    path: questionPath(ref),
    subject,
  });
}

export function answerQuestion(
  subject: EngineClaimSubject,
  ref: string,
  body: AnswerQuestionRequest,
) {
  return call<EngineQuestion>({
    method: "POST",
    path: `${questionPath(ref)}/answer`,
    body,
    subject,
  });
}

export function deleteQuestion(subject: EngineClaimSubject, ref: string) {
  return call<DeleteQuestionResponse>({
    method: "DELETE",
    path: questionPath(ref),
    subject,
  });
}

export function questionScore(subject: EngineClaimSubject) {
  return call<QuestionScoreResponse>({
    method: "GET",
    path: "/v1/questions/score",
    subject,
  });
}

function questionPath(ref: string) {
  return `/v1/questions/${encodeURIComponent(ref)}`;
}

async function call<T>({
  method,
  path,
  body,
  subject,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}: {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  subject?: EngineClaimSubject;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<T> {
  const config = requireEngineConfig();
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  let answer: T | undefined;
  try {
    response = await fetch(`${config.url}${path}`, {
      method,
      headers: headers(config, subject),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (response.ok) answer = (await response.json()) as T;
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new EngineHttpError(0, timedOut ? "timeout" : "unreachable");
  }

  if (!response.ok) {
    const { code, field } = await readError(response);
    throw new EngineHttpError(response.status, code, field);
  }
  return answer as T;
}

function headers(config: EngineConfig, subject?: EngineClaimSubject) {
  const result: Record<string, string> = {
    authorization: `Bearer ${config.serviceKey}`,
    "content-type": "application/json",
  };
  if (subject) {
    result["x-user-claim"] = createEngineClaim({
      subject,
      key: config.claimKey,
    });
  }
  return result;
}

// Only a short code and a short property name made of lowercase letters are
// ever kept.
async function readError(response: Response) {
  try {
    const parsed = (await response.json()) as {
      error?: { code?: unknown; field?: unknown };
    };
    const { code, field } = parsed?.error ?? {};
    return {
      code:
        typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code)
          ? code
          : "unknown",
      field:
        typeof field === "string" && /^[a-z0-9_]{1,64}$/.test(field)
          ? field
          : undefined,
    };
  } catch {
    // not JSON
  }
  return { code: "unknown", field: undefined };
}
