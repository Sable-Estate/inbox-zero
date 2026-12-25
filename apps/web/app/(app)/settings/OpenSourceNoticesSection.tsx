import { BRAND_NAME, LEGACY_BRAND_NAME } from "@/utils/branding";
import { SOURCE_REPOSITORY_URL } from "@/utils/source-repository";

/**
 * Attribution for the project this product builds on. The link and the names
 * stay whatever the deployment is called.
 */
export function OpenSourceNoticesSection() {
  return (
    <section className="border-b border-gray-200 px-4 py-6 dark:border-slate-800 sm:px-6">
      <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">
        Open source notices
      </h2>
      <p className="mt-2 text-sm text-gray-700 dark:text-slate-300">
        {BRAND_NAME} builds on {LEGACY_BRAND_NAME}, which is licensed under the
        GNU Affero General Public License v3.0. The licence, its copyright
        notices and the source code are in{" "}
        <a
          className="underline"
          href={SOURCE_REPOSITORY_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          our public source repository
        </a>
        .
      </p>
    </section>
  );
}
