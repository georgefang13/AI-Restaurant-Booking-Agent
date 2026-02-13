import { tool, generateText, Output } from 'ai';
import { z } from 'zod';
import {
  PartialReservationIntentSchema,
  PartialReservationIntent,
  IntentExtractionResult,
  getMissingFields,
  isIntentComplete,
  OccasionSchema,
} from '../types.js';

// Schema for LLM to extract reservation details
const ExtractedIntentSchema = z.object({
  restaurant: z.string().nullable().describe('Restaurant name mentioned by user'),
  date: z.string().nullable().describe('Date in YYYY-MM-DD format. Convert relative dates like "tomorrow", "Thursday" to actual dates.'),
  time: z.string().nullable().describe('Time in HH:MM 24h format. Convert "7pm" to "19:00", "noon" to "12:00", etc.'),
  partySize: z.number().nullable().describe('Number of guests/people in the party'),
  contactEmail: z.string().nullable().describe('Email address if provided'),
  contactPhone: z.string().nullable().describe('Phone number if provided'),
  firstName: z.string().nullable().describe('First name if provided'),
  lastName: z.string().nullable().describe('Last name if provided'),
  occasion: OccasionSchema.optional().describe('Special occasion (birthday, date_night, anniversary, business_meal, celebration)'),
  specialRequests: z.string().nullable().describe('Any special requests mentioned (e.g., window seat, dietary restrictions)'),
});

/**
 * Extract reservation intent from user message using LLM
 */
async function extractIntentFromMessage(
  userMessage: string,
  currentIntent: PartialReservationIntent | undefined,
  model: string
): Promise<IntentExtractionResult> {
  const today = new Date();
  // Use local date, NOT UTC — toISOString() returns UTC which can be a day ahead in the evening
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const currentYear = today.getFullYear();
  
  const { output: extracted } = await generateText({
    model,
    output: Output.object({ schema: ExtractedIntentSchema }),
    prompt: `Extract reservation details from the user's message. Today's date is ${todayStr} (year ${currentYear}).

            Current known details:
            ${JSON.stringify(currentIntent || {}, null, 2)}

            User message: "${userMessage}"

            Extract any new reservation details mentioned. For dates:
            - "today" = ${todayStr}
            - "tomorrow" = calculate the next day
            - Day names like "Thursday" = find the next occurrence of that day FROM today (${todayStr})
            - "Feb 22" or "February 22" = ${currentYear}-02-22 (use the CURRENT year ${currentYear})
            - IMPORTANT: The current year is ${currentYear}. Always use ${currentYear} unless the user explicitly says a different year, or the next instance of the month specified is in the next year (e.g. if today is Feb 12, 2026 and the user says "Jan 22", use 2027-01-22 since there is no Jan in 2026 that is not in the past).
            - Specific dates should be in YYYY-MM-DD format

            For times:
            - Convert to 24h format (e.g., "7pm" = "19:00", "noon" = "12:00")

            Return null for any field not mentioned or unclear.`,
  });

  // Merge extracted with current intent
  const mergedIntent: PartialReservationIntent = {
    ...currentIntent,
  };

  // If output parsing failed, return current intent as-is
  if (!extracted) {
    console.warn('[Intent] Failed to parse structured output from model');
    const missingFields = getMissingFields(mergedIntent);
    return { intent: mergedIntent, missingFields, isComplete: isIntentComplete(mergedIntent) };
  }

  // Only update fields that were extracted (non-null)
  if (extracted.restaurant) mergedIntent.restaurant = extracted.restaurant;
  if (extracted.date) mergedIntent.date = extracted.date;
  if (extracted.time) mergedIntent.time = extracted.time;
  if (extracted.partySize) mergedIntent.partySize = extracted.partySize;
  if (extracted.contactEmail) mergedIntent.contactEmail = extracted.contactEmail;
  if (extracted.contactPhone) mergedIntent.contactPhone = extracted.contactPhone;
  if (extracted.firstName) mergedIntent.firstName = extracted.firstName;
  if (extracted.lastName) mergedIntent.lastName = extracted.lastName;
  if (extracted.occasion) mergedIntent.occasion = extracted.occasion;
  if (extracted.specialRequests) mergedIntent.specialRequests = extracted.specialRequests;

  const missingFields = getMissingFields(mergedIntent);

  return {
    intent: mergedIntent,
    missingFields,
    isComplete: isIntentComplete(mergedIntent),
  };
}

/**
 * Tool for extracting reservation intent from user messages
 */
export const extractIntentTool = tool({
  description: `Extract reservation details from user message. Parses natural language to identify:
    - Restaurant name
    - Date (converts relative dates like "tomorrow", "Thursday" to YYYY-MM-DD)
    - Time (converts to 24h format like "19:00")
    - Party size (number of guests)
    - Contact email and phone
    Returns the merged intent with any previously known details, plus a list of still-missing required fields.`,
  inputSchema: z.object({
    userMessage: z.string().describe('The user message to extract intent from'),
    currentIntent: PartialReservationIntentSchema.optional().describe('Previously extracted intent to merge with'),
  }),
  execute: async ({ userMessage, currentIntent }) => {
    // Use the gateway model for extraction
    const result = await extractIntentFromMessage(
      userMessage,
      currentIntent,
      'anthropic/claude-3.5-haiku'
    );
    return result;
  },
});

/**
 * Tool to ask user for missing information. Doesn't usually get used, LLM can answer itself. 
 */
export const askUserTool = tool({
  description: `Generate a follow-up question to ask the user for missing reservation details.
Use this when required fields are missing from the reservation intent.`, // to decide when to use
  inputSchema: z.object({
    missingFields: z.array(z.string()).describe('List of missing required fields'),
    currentIntent: PartialReservationIntentSchema.optional().describe('Current partial intent'),
  }),
  execute: async ({ missingFields, currentIntent }) => {
    // Generate a natural question based on what's missing
    const fieldQuestions: Record<string, string> = {
      restaurant: 'Which restaurant would you like to book?',
      date: 'What date would you like to make the reservation for?',
      time: 'What time would you prefer?',
      partySize: 'How many people will be dining?',
      contactEmail: 'What email address should we use for the reservation confirmation?',
      contactPhone: 'What phone number should we use for the reservation?',
    };

    // Prioritize questions - restaurant/date/time/partySize first, then contact info
    const priorityOrder = ['restaurant', 'date', 'time', 'partySize', 'contactEmail', 'contactPhone'];
    const sortedMissing = missingFields.sort(
      (a, b) => priorityOrder.indexOf(a) - priorityOrder.indexOf(b)
    );

    // If we have basic info but missing contact, ask for both at once
    if (
      sortedMissing.length === 2 &&
      sortedMissing.includes('contactEmail') &&
      sortedMissing.includes('contactPhone')
    ) {
      return {
        question: `To complete your reservation at ${currentIntent?.restaurant} for ${currentIntent?.partySize} on ${currentIntent?.date} at ${currentIntent?.time}, I'll need your contact information. What's your email and phone number?`,
        askingFor: ['contactEmail', 'contactPhone'],
      };
    }

    // Ask for the highest priority missing field
    const field = sortedMissing[0];
    return {
      question: fieldQuestions[field] || `Could you provide your ${field}?`,
      askingFor: [field],
    };
  },
});
