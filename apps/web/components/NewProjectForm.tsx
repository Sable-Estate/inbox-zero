"use client";

import { useState } from "react";
import { useAction } from "next-safe-action/hooks";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toastError } from "@/components/Toast";
import { createProjectAction } from "@/utils/actions/projects";
import { getActionErrorMessage } from "@/utils/error";
import { cn } from "@/utils";

// Asks for a name and a kind, and creates the project.
export function NewProjectForm({
  onCreated,
  onCancel,
}: {
  onCreated: (project: { id: string; name: string }) => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"project" | "legal">("project");
  const { execute, isExecuting } = useAction(createProjectAction, {
    onSuccess: ({ data }) => {
      if (data) onCreated({ id: data.id, name: name.trim() });
    },
    onError: ({ error }) =>
      toastError({ description: getActionErrorMessage(error) }),
  });

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim()) execute({ name, kind });
      }}
    >
      <Input
        autoFocus
        aria-label={t`Name`}
        placeholder={t`Name`}
        value={name}
        maxLength={200}
        onChange={(event) => setName(event.target.value)}
        className="min-h-[44px]"
      />
      <fieldset className="flex gap-2">
        <legend className="sr-only">
          <Trans>Kind</Trans>
        </legend>
        {(
          [
            ["project", t`Project`],
            ["legal", t`Legal case`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={kind === value}
            onClick={() => setKind(value)}
            className={cn(
              "min-h-[44px] flex-1 rounded-md border border-border px-3 text-sm",
              kind === value && "border-primary bg-accent font-medium",
            )}
          >
            {label}
          </button>
        ))}
      </fieldset>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          type="submit"
          loading={isExecuting}
          disabled={!name.trim()}
          className="min-h-[44px]"
        >
          <Trans>Create</Trans>
        </Button>
      </div>
    </form>
  );
}
