export function isSameMicrosoftProviderAccount({
  currentProviderAccountId,
  nextProviderAccountId,
  legacyProviderAccountIds = [],
}: {
  currentProviderAccountId: string;
  nextProviderAccountId: string;
  legacyProviderAccountIds?: string[];
}) {
  return (
    currentProviderAccountId === nextProviderAccountId ||
    legacyProviderAccountIds.includes(currentProviderAccountId)
  );
}
