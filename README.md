# AI Restaurant Booking Agent

An AI-powered agent that makes real restaurant reservations on OpenTable through browser automation. Give it a natural language instruction like _"Book Ozumo for 7pm Thursday for 2"_ and it handles the entire flow: searching, selecting time slots, choosing seating, filling forms, and completing verification.

## Architecture

The system splits responsibilities between an **LLM** (conversation, intent parsing, user interaction) and a **deterministic flow engine** (browser automation, form filling, state detection).

| File | Role |
|------|------|
| `src/index.ts` | Terminal chat loop, conversation history, streaming output |
| `src/agent.ts` | System prompt, tool registry, LLM configuration |
| `src/types.ts` | Shared Zod schemas and TypeScript interfaces |
| `src/tools/intent.ts` | LLM-powered parsing of user messages into structured reservation data |
| `src/tools/opentable.ts` | Playwright browser singleton, navigation, tool definitions |
| `src/tools/flow-engine.ts` | Deterministic state machine for booking UI automation |

### Design Decisions

- **Just-in-time data collection** -- Only asks for restaurant, date, time, and party size upfront. Contact info is requested only when the booking flow actually needs it.
- **State machine, not scripted steps** -- The flow engine detects the current page state and applies the appropriate handler, making it resilient to variations between restaurants.
- **LLM handles conversation, not clicks** -- The LLM never touches the browser. It calls tools, which delegate to the deterministic flow engine.

## Tech Stack

- **[Vercel AI SDK](https://sdk.vercel.ai/)** -- Agent framework with streaming, tool calling, and structured output
- **[Playwright](https://playwright.dev/)** -- Browser automation (Firefox)
- **[Zod](https://zod.dev/)** -- Schema validation for tool inputs/outputs
- **[Anthropic Models](https://www.anthropic.com/)** -- LLM for conversation and intent extraction
- **TypeScript** -- Strict mode, ES modules

## Setup

### Prerequisites

- [Node.js](https://nodejs.org/) v18+
- [pnpm](https://pnpm.io/)

### Install

```bash
pnpm install
npx playwright install firefox
```

### Configure

Create a `.env` file in the project root:

```
AI_GATEWAY_API_KEY=your_api_key_here
```

### Run

```bash
pnpm start          # normal mode
```

## How It Works

1. You type a booking request in natural language
2. The LLM extracts intent (restaurant, date, time, party size)
3. Playwright opens Firefox and navigates to OpenTable
4. The flow engine loops: **detect page state** then **handle it**
5. When user input is needed (seating choice, phone number, verification code), control returns to the LLM which asks you
6. Once confirmed, the agent reports the reservation details

### Supported Booking States

The flow engine recognizes and handles these OpenTable page states:

| State | What Happens |
|-------|-------------|
| `TIME_SLOTS` | Clicks the requested time slot |
| `SEATING_PREFERENCE` | Extracts options, asks user to choose |
| `EXPERIENCE_SELECTION` | Auto-selects Standard Reservation over paid packages |
| `CONTACT_FORM` | Fills phone/email/name, requests missing info from user |
| `TERMS_REQUIRED` | Checks the terms and conditions checkbox |
| `ADD_ONS` | Unchecks marketing emails, checks text updates, clicks Complete |
| `VERIFICATION_CODE` | Pauses for user to enter SMS code |
| `CREDIT_CARD_REQUIRED` | Returns the URL for manual completion |
| `CONFIRMED` | Reports success with confirmation number |
| `UNKNOWN` | Extracts a page summary for debugging |
