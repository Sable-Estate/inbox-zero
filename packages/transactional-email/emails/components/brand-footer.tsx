import { Hr, Img, Link, Section } from "@react-email/components";
import { BRAND_ICON_URL, BRAND_NAME, BRAND_URL } from "../../src/brand";

const HOMEPAGE_URL = `${BRAND_URL}`;
const ICON_URL = BRAND_ICON_URL;

export function BrandFooter() {
  return (
    <>
      <Hr className="m-0 border-gray-200" />
      <Section className="bg-[#FDFDFD] px-8 py-4">
        <Link
          href={HOMEPAGE_URL}
          className="text-[11px] text-gray-500 no-underline"
        >
          <table cellPadding="0" cellSpacing="0">
            <tr>
              <td className="pr-1 align-middle text-[11px] text-gray-500">
                Sent via
              </td>
              <td className="pr-1.5 align-middle">
                <Img
                  src={ICON_URL}
                  width="14"
                  height="14"
                  alt=""
                  className="block"
                />
              </td>
              <td className="align-middle text-[11px] font-semibold text-gray-700">
                {BRAND_NAME}
              </td>
            </tr>
          </table>
        </Link>
      </Section>
    </>
  );
}
