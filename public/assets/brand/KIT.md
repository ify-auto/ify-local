# ify UI Kit

A practical starting point for ify’s digital products and website. Color values are suggested working values; match them to the final logo artwork before publishing.

## Brand feel

Clear, calm, capable, and human. The interface should help people feel informed and in control while navigating visa appointments. Never imply that ify guarantees an appointment or visa approval.

## Color palette

| Token | Hex | Use |
|---|---|---|
| `ify-navy` | `#102B4E` | Primary brand color, headings, primary buttons |
| `waypoint-teal` | `#168C8C` | Logo accent, links, progress indicators, selected states |
| `warm-white` | `#FBF8F5` | Main page background |
| `white` | `#FFFFFF` | Cards, forms, and content panels |
| `slate` | `#475569` | Body text and supporting information |
| `pale-teal` | `#E8F4F2` | Helpful tips, confirmations, and progress sections |
| `alert-amber` | `#A65B00` | Important notices; use sparingly |

Keep navy dominant, teal as a restrained accent, and warm white as the main background. Check color contrast in the actual interface, especially for small text and buttons. Don’t use color alone to communicate status—include a label, icon, or both.

## Backgrounds and surfaces

- **Main website:** Warm white.
- **Forms and dashboard panels:** White on warm white, separated with a subtle border.
- **Helpful or successful states:** Pale teal with navy text.
- **Primary buttons:** Navy background with white text.
- **Secondary actions:** White or warm-white background with navy text and a clear border.
- **Alerts:** Pale amber background with dark text and a descriptive label.
- **Logo:** Use the full-color logo on warm white or white. Create a separate reversed version for dark backgrounds and check that the teal details remain visible.

## Typography

Use **Inter** for headings, body text, and product screens. Inter is designed for screen readability and is available under the SIL Open Font License. <citation src="1"></citation>

| UI element | Font style | Starter size |
|---|---|---:|
| Page title | Inter Bold or SemiBold | 32–40 px |
| Section heading | Inter SemiBold | 24–28 px |
| Body text | Inter Regular | 16–18 px |
| Buttons and labels | Inter Medium or SemiBold | 14–16 px |
| Supporting text | Inter Regular | 14–16 px |
| Small labels | Inter Medium | 12–14 px |

Keep the custom **ify** logo lettering as supplied; don’t recreate the wordmark by typing it in a standard font. Use sentence case for headings and buttons, short paragraphs, and comfortable line spacing. Avoid all-caps for important instructions.

## UI writing and status cues

- Use clear, direct language.
- Explain what the user needs to do next.
- Distinguish appointment monitoring, alerts, and booking assistance clearly.
- Avoid promises such as “guaranteed appointment” or “visa approval.”
- Pair each status color with text, such as “Monitoring,” “Action needed,” or “Appointment found.”

## Suggested design tokens

```css
:root {
  --color-ify-navy: #102B4E;
  --color-waypoint-teal: #168C8C;
  --color-warm-white: #FBF8F5;
  --color-white: #FFFFFF;
  --color-slate: #475569;
  --color-pale-teal: #E8F4F2;
  --color-alert-amber: #A65B00;

  --font-family: "Inter", sans-serif;
}
