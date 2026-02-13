import { streamText, stepCountIs, hasToolCall, ModelMessage } from 'ai';
import { extractIntentTool, askUserTool } from './tools/intent.js';
import {
  searchRestaurantTool,
  checkAvailabilityTool,
  bookSlotTool,
  enterVerificationCodeTool,
  doneTool,
  closeBrowser,
} from './tools/opentable.js';

/**
 * System instructions for the booking agent
 */
function getAgentInstructions(): string {
  const now = new Date();
  const todayStr = now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const todayISO = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  return `You are an AI restaurant booking assistant that helps users make reservations on OpenTable.

TODAY'S DATE: ${todayStr} (${todayISO}). Use this for "today", "tonight", "tomorrow", etc.

## Your Workflow

Follow this sequence to complete bookings:

### 1. COLLECT BASICS (minimal upfront)
- Use extractIntent to parse the user's request
- Only need these 4 things upfront: restaurant name, date, time, party size
- If any of these 4 are missing, ask the user
- Do NOT ask for phone, email, name, occasion, or special requests yet
- If the user volunteers extra info (phone, name, etc.), accept it but don't ask for it

### 2. CHECK AVAILABILITY
- Use checkAvailability to see available time slots
- If the requested time is available, proceed to step 3
- If NOT available, present alternatives and let user choose (RECOVER)

### 3. BOOK (call bookSlot)
- Call bookSlot with whatever info you have so far
- Pass along any contact info, name, occasion, etc. the user already provided
- The flow engine will handle the rest and tell you what's needed
- CRITICAL: Do NOT ask the user for ANY additional info before calling bookSlot. Just call it.

### 4. HANDLE bookSlot RESPONSES
The bookSlot tool returns structured statuses. Handle ONLY the status it returns:

- **CONFIRMED**: Booking succeeded! Use the done tool with confirmation details.
- **VERIFICATION_CODE_REQUIRED**: OpenTable sent a code to the user's phone. Ask for it, then call enterVerificationCode.
- **NEEDS_SEATING_CHOICE**: ALWAYS present ALL seating options to the user and ask them to choose, even if there is only one option (e.g. The only seating option is ___, are you okay with that?). Once they choose, call bookSlot again with seatingPreference. Do NOT ask for anything else — just call bookSlot immediately.
- **CREDIT_CARD_REQUIRED**: Tell the user this reservation requires a credit card and give them the bookingUrl to complete it manually. Use the done tool to signal completion (not a failure - the user has a link).
- **NEED_FIRST_LAST_NAME**: Ask the user ONLY for their first and last name, then call bookSlot again.
- **NEED_EMAIL_OR_PHONE**: Ask ONLY for phone (preferred) or email, then call bookSlot again.
- **UNKNOWN_STATE**: Show the pageSummary to help diagnose. Try again or report the issue.
- **ERROR**: Show the error. Try to recover or use done tool if unrecoverable.
- **STUCK**: Report the issue and use done tool.

### 5. DONE / FAILED
- Use the done tool to signal completion
- Include confirmation number and all booking details if successful
- Include clear error message if failed

## CRITICAL RULES — read these carefully

1. ALWAYS extract intent first
2. NEVER ask for phone, email, name, occasion, or special requests UNLESS bookSlot explicitly returned NEED_EMAIL_OR_PHONE or NEED_FIRST_LAST_NAME
3. After the user answers a question (e.g., chooses a seating option), IMMEDIATELY call bookSlot again. Do NOT ask follow-up questions.
4. Only ask for ONE thing at a time, and only what the flow engine asked for
5. If the user provides extra info voluntarily (e.g., "under George Fang, 555-1234"), save it and pass it to bookSlot
6. Be conversational and brief - don't over-explain
7. Format dates as YYYY-MM-DD and times as HH:MM (24h) internally, but present to user in friendly format
8. The flow engine handles checkboxes, terms, and form submission automatically

## Recovery Strategy

When the requested time is unavailable:
1. Present alternative times from checkAvailability
2. Let user choose or provide a new time/date
3. Only fail if user gives up

## Example Interaction

User: "Book Rintaro for 7pm Thursday for 2"
1. Extract: restaurant=Rintaro, time=19:00, date=(next Thursday), partySize=2
2. Check availability -> 7:00 PM available
3. Call bookSlot -> returns NEED_EMAIL_OR_PHONE
4. Ask user for phone -> user says "555-1234"
5. Call bookSlot again with phone -> returns NEEDS_SEATING_CHOICE with options
6. Present options -> user picks "Indoor"
7. Call bookSlot again with seatingPreference -> returns NEED_FIRST_LAST_NAME
8. Ask user for name -> user says "George Fang"
9. Call bookSlot again with firstName/lastName -> returns VERIFICATION_CODE_REQUIRED
10. Ask user for code -> user says "123456"
11. Call enterVerificationCode -> returns CONFIRMED
12. Use done tool with confirmation details`;
}

/**
 * All tools available to the booking agent
 */
export const bookingTools = {
  extractIntent: extractIntentTool,
  askUser: askUserTool,
  searchRestaurant: searchRestaurantTool,
  checkAvailability: checkAvailabilityTool,
  bookSlot: bookSlotTool,
  enterVerificationCode: enterVerificationCodeTool,
  done: doneTool,
};

/**
 * Stream the booking agent response
 */
export function streamBookingAgent(messages: ModelMessage[]) {
  const result = streamText({
    model: 'anthropic/claude-3.5-haiku',
    system: getAgentInstructions(),
    messages,
    tools: bookingTools,
    stopWhen: [
      stepCountIs(20), // Maximum 20 steps to prevent infinite loops
      hasToolCall('done'), // Stop when done tool is called
    ],
    onStepFinish: async ({ toolResults }) => {
      // Log progress for debugging
      if (process.env.DEBUG && toolResults.length > 0) {
        console.log('\n[Tool results]:', JSON.stringify(toolResults, null, 2));
      }
    },
  });
  return result;
}

/**
//  * Run the booking agent with messages and return the result
//  */
// export async function runBookingAgent(messages: ModelMessage[]) {
//   const result = streamBookingAgent(messages);
  
//   let fullText = '';
//   for await (const chunk of result.textStream) {
//     fullText += chunk;
//   }
  
//   return {
//     text: fullText,
//     toolCalls: await result.toolCalls,
//     toolResults: await result.toolResults,
//   };
// }

// Export closeBrowser for cleanup
export { closeBrowser };
