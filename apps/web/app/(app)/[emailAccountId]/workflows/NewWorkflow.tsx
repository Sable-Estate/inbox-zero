"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import type { GetOutputsResponse } from "@/app/api/user/outputs/route";
import type { RulesResponse } from "@/app/api/user/rules/route";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  draftFromOutputAction,
  draftFromRuleAction,
  draftFromWordsAction,
} from "@/utils/actions/workflows";
import { MAX_WORDS } from "@/utils/workflows/draft/draft";
import type { DraftResult } from "@/utils/workflows/draft/types";
import { WorkflowEditor } from "./WorkflowEditor";
import { run, useWorkflowOperations } from "./workflow-operations";

const SELECT =
  "w-full rounded-md border bg-background px-3 py-2 text-sm max-[820px]:min-h-11";

export function NewWorkflow({
  outputId,
  ruleId,
}: {
  outputId?: string;
  ruleId?: string;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { problemText } = useWorkflowOperations();
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<(DraftResult & { key: number }) | null>(
    null,
  );
  const started = useRef(false);
  const { data: outputs } = useSWR<GetOutputsResponse>("/api/user/outputs");
  const { data: rules } = useSWR<RulesResponse>("/api/user/rules");
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const draftWith = async (
    action: () => Promise<
      | {
          data?:
            | { ok: true; value: DraftResult }
            | { ok: false; problem: Parameters<typeof problemText>[0] };
        }
      | undefined
    >,
  ) => {
    setBusy(true);
    setError(null);
    const outcome = await run(action as never);
    setBusy(false);
    if (outcome.ok)
      setResult({ ...(outcome.value as DraftResult), key: Date.now() });
    else setError(problemText(outcome.problem));
  };

  const fromWords = () =>
    draftWith(() => draftFromWordsAction(emailAccountId, { words, timeZone }));
  const fromOutput = (id: string) =>
    draftWith(() =>
      draftFromOutputAction(emailAccountId, { outputId: id, timeZone }),
    );
  const fromRule = (id: string) =>
    draftWith(() =>
      draftFromRuleAction(emailAccountId, { ruleId: id, timeZone }),
    );

  // An output's own page links here with its id.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (outputId) fromOutput(outputId);
    else if (ruleId) fromRule(ruleId);
  });

  if (result)
    return (
      <WorkflowEditor
        key={result.key}
        initial={result.draft}
        note={result.fallback ? "fallback" : result.fromRule ? "rule" : null}
      />
    );

  return (
    <div className="space-y-6 min-[821px]:max-w-2xl">
      <div>
        <label htmlFor="wf-words" className="font-medium text-sm">
          <Trans>What should happen?</Trans>
        </label>
        <Textarea
          id="wf-words"
          className="mt-1"
          rows={5}
          maxLength={MAX_WORDS}
          value={words}
          placeholder={t`Every Monday at 8, list the open invoices and mail the list to me`}
          onChange={(e) => setWords(e.target.value)}
        />
        {error && (
          <p role="alert" className="mt-2 text-destructive text-sm">
            {error}
          </p>
        )}
        <Button
          size="lg"
          className="mt-3 max-[820px]:min-h-11 max-[820px]:w-full"
          loading={busy}
          disabled={!words.trim()}
          onClick={fromWords}
        >
          <Trans>Continue</Trans>
        </Button>
      </div>

      <div className="space-y-3 text-sm">
        {(outputs?.outputs.length ?? 0) > 0 && (
          <div>
            <label htmlFor="wf-output" className="text-muted-foreground">
              <Trans>Start from a saved output</Trans>
            </label>
            <select
              id="wf-output"
              className={`${SELECT} mt-1`}
              value=""
              disabled={busy}
              onChange={(e) => e.target.value && fromOutput(e.target.value)}
            >
              <option value="">{t`Choose…`}</option>
              {outputs?.outputs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.title}
                </option>
              ))}
            </select>
          </div>
        )}
        {(rules?.length ?? 0) > 0 && (
          <div>
            <label htmlFor="wf-rule" className="text-muted-foreground">
              <Trans>Start from an email rule</Trans>
            </label>
            <select
              id="wf-rule"
              className={`${SELECT} mt-1`}
              value=""
              disabled={busy}
              onChange={(e) => e.target.value && fromRule(e.target.value)}
            >
              <option value="">{t`Choose…`}</option>
              {rules?.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
    </div>
  );
}
