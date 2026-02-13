import 'dotenv/config';
import * as readline from 'node:readline/promises';
import { streamBookingAgent, closeBrowser } from './agent.js';
import { ModelMessage } from 'ai';

// Create readline interface
const terminal = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

// Store conversation history
const messages: ModelMessage[] = [];

// Helper to check for abort errors
function isAbortError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'ABORT_ERR';
}

/**
 * Main chat loop for the booking agent
 */
async function main() {
  console.log('🍽️  OpenTable Booking Agent');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('I can help you make restaurant reservations on OpenTable.');
  console.log('Try: "Book Rintaro for 7pm Thursday for 2"');
  console.log('Type "quit" or press Ctrl+C to exit.\n');

  while (true) {
    let userInput: string;
    
    try {
      userInput = await terminal.question('You: ');
    } catch (err) {
      if (isAbortError(err)) {
        console.log('\n\nGoodbye! 👋');
        break;
      }
      throw err;
    }

    // Handle quit command
    if (userInput.toLowerCase() === 'quit' || userInput.toLowerCase() === 'exit') {
      console.log('\nGoodbye! 👋');
      break;
    }

    // Skip empty input
    if (!userInput.trim()) {
      continue;
    }

    // Add user message to history
    messages.push({ role: 'user', content: userInput });

    try {
      // Stream the agent response
      process.stdout.write('\nAssistant: ');
      
      const result = streamBookingAgent(messages);

      let fullResponse = '';
      
      // Stream text output
      for await (const chunk of result.textStream) {
        process.stdout.write(chunk);
        fullResponse += chunk;
      }
      
      // Get the final result to check for tool calls
      const toolCalls = await result.toolCalls;
      
      // Log tool activity if in debug mode
      if (process.env.DEBUG && toolCalls.length > 0) {
        console.log('\n\n[Tools used:', toolCalls.map(tc => tc.toolName).join(', '), ']');
      }

      // Check if the done tool was called
      const doneCall = toolCalls.find(tc => tc.toolName === 'done');
      
      if (doneCall && 'input' in doneCall) {
        const doneInput = doneCall.input as {
          success: boolean;
          confirmationNumber?: string;
          restaurantName?: string;
          date?: string;
          time?: string;
          partySize?: number;
          message: string;
          error?: string;
        };
        
        console.log('\n');
        
        if (doneInput.success) {
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          console.log('✅ RESERVATION CONFIRMED');
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          if (doneInput.confirmationNumber) {
            console.log(`Confirmation #: ${doneInput.confirmationNumber}`);
          }
          if (doneInput.restaurantName) {
            console.log(`Restaurant: ${doneInput.restaurantName}`);
          }
          if (doneInput.date) {
            console.log(`Date: ${doneInput.date}`);
          }
          if (doneInput.time) {
            console.log(`Time: ${doneInput.time}`);
          }
          if (doneInput.partySize) {
            console.log(`Party Size: ${doneInput.partySize}`);
          }
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
        } else {
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          console.log('❌ BOOKING FAILED');
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          if (doneInput.error) {
            console.log(`Reason: ${doneInput.error}`);
          }
          console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
        }
        
        // Clear messages for next booking
        messages.length = 0;
        console.log('Ready for a new booking request.\n');
      } else {
        console.log('\n');
      }

      // Add assistant response to history
      if (fullResponse) {
        messages.push({ role: 'assistant', content: fullResponse });
      }

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      
      // Handle common errors gracefully
      if (errorMessage.includes('503') || errorMessage.includes('Service Unavailable')) {
        console.log('\n\n⚠️  The AI service is temporarily unavailable. Please try again in a moment.\n');
      } else if (errorMessage.includes('rate limit') || errorMessage.includes('429')) {
        console.log('\n\n⚠️  Rate limit reached. Please wait a moment before trying again.\n');
      } else {
        console.error('\n\n❌ Error:', errorMessage, '\n');
        if (process.env.DEBUG) {
          console.error(error);
        }
      }
    }
  }

  // Cleanup
  await closeBrowser();
  terminal.close();
}

// Handle uncaught errors
process.on('uncaughtException', async (error) => {
  console.error('Uncaught exception:', error);
  await closeBrowser();
  process.exit(1);
});

process.on('unhandledRejection', async (reason) => {
  console.error('Unhandled rejection:', reason);
  await closeBrowser();
  process.exit(1);
});

// Run the main function
main().catch(async (error) => {
  console.error('Fatal error:', error);
  await closeBrowser();
  process.exit(1);
});
