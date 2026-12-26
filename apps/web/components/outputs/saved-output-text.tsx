"use client";

import { memo } from "react";
import { AiText } from "@/components/ai-elements/ai-text";
import { cn } from "@/utils/index";

/** Saved-output text shows raw HTML as the text it is. */
export const SavedOutputText = memo(({ text }: { text: string }) => (
  <AiText
    className={cn("size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0")}
    rawHtml={false}
  >
    {text}
  </AiText>
));

SavedOutputText.displayName = "SavedOutputText";
