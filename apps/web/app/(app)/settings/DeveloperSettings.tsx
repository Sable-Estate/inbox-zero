"use client";

import { useState } from "react";
import { Trans } from "@lingui/react/macro";
import { WebhookIcon } from "lucide-react";
import { AddCustomMcpServerDialog } from "@/app/(app)/[emailAccountId]/integrations/AddCustomMcpServerDialog";
import { ApiKeysSection } from "@/app/(app)/[emailAccountId]/settings/ApiKeysSection";
import { DecisionModelSection } from "@/app/(app)/[emailAccountId]/settings/DecisionModelSection";
import { ModelSection } from "@/app/(app)/[emailAccountId]/settings/ModelSection";
import { WebhookSection } from "@/app/(app)/[emailAccountId]/settings/WebhookSection";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleHeading,
} from "@/components/ui/collapsible";
import {
  Item,
  ItemActions,
  ItemCard,
  ItemContent,
  ItemSeparator,
  ItemTitle,
} from "@/components/ui/item";
import { useIntegrationsEnabled } from "@/hooks/useFeatureFlags";
import { usePremium } from "@/hooks/usePremium";
import { useUser } from "@/hooks/useUser";
import { hasTierAccess } from "@/utils/premium";
import { env } from "@/env";

/** What most people never need, folded away and closed until opened. */
export function DeveloperSettings() {
  const [open, setOpen] = useState(false);
  const { data: user } = useUser();
  const integrationsEnabled = useIntegrationsEnabled();
  const { tier } = usePremium();
  const canAddServer =
    integrationsEnabled &&
    hasTierAccess({ tier: tier || null, minimumTier: "PLUS_MONTHLY" });

  const showWebhook = env.NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED !== false;
  const showApi = Boolean(env.NEXT_PUBLIC_EXTERNAL_API_ENABLED);
  const showModel = !env.NEXT_PUBLIC_AI_MODEL_SETTINGS_DISABLED;
  const cards = [
    showModel && (
      <ItemCard key="model" className="p-4">
        <ModelSection />
      </ItemCard>
    ),
    showModel && user?.isDecisionModelAvailable && (
      <ItemCard key="decision">
        <DecisionModelSection />
      </ItemCard>
    ),
    (showWebhook || showApi) && (
      <ItemCard key="webhook-api">
        {showWebhook && <WebhookSection />}
        {showWebhook && showApi && <ItemSeparator />}
        {showApi && <ApiKeysSection />}
      </ItemCard>
    ),
    canAddServer && (
      <ItemCard key="custom-server">
        <Item size="sm">
          <ItemContent>
            <ItemTitle>
              <Trans>Your own MCP server</Trans>
            </ItemTitle>
          </ItemContent>
          <ItemActions>
            <AddCustomMcpServerDialog />
          </ItemActions>
        </Item>
      </ItemCard>
    ),
  ].filter(Boolean);

  if (cards.length === 0) return null;

  return (
    <section className="space-y-4">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleHeading className="uppercase tracking-wide">
          <WebhookIcon className="size-5" />
          <Trans>For developers</Trans>
        </CollapsibleHeading>
        <CollapsibleContent className="space-y-4 pt-2">
          {cards}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
