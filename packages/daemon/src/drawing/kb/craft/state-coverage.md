# State coverage rules

> Which states every list, table, form and panel must show: loading, empty, error, populated, edge.
> Adapted from open-design craft/state-coverage.md (Apache-2.0); trimmed.

The most common failure of generated UI is drawing only the filled state. In a prototype, show the other states too (as extra sections, tabs, or a state switcher).

## The five states

| State | When | Must contain |
|---|---|---|
| Loading | data on the way | skeleton or spinner shaped like the content |
| Empty | nothing yet, or no results | headline, plain explanation, one primary action |
| Error | the request or validation failed | what happened, why if known, what to do (retry); user input kept |
| Populated | data present | the main design |
| Edge | long strings, many rows, missing optional fields | a layout that does not break |

## Forms

- Validate on blur, not on the first keystroke; remove the error as soon as the input is valid.
- While submitting: the button shows progress, fields are locked; on failure the input is kept.

## Empty and error

- First use: headline, one value sentence, primary action.
- No results: repeat the query, suggest alternatives.
- Never show an error as an empty state.
- Error text answers: what happened ("Your card was declined"), why if known, what the user can do. Never just "Something went wrong".
- Match the error to its scope: a field error stays at the field, not a full-page error.

## Accessibility of states

- Inline error: `role="alert"`, focus moves to the first wrong field.
- Toast or quiet confirmation: `role="status"`, focus stays.
- Loading: `role="status"` with text ("Loading..."); never a spinner without a timeout.
- Color alone never carries an error: add an icon or text.
