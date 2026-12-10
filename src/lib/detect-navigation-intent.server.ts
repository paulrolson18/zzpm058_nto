/**
 * Copyright 2026 Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import OpenAI from 'openai';
import type { NavigationCategory } from '@/lib/navigation-category-cache.server';
import { createCategoryUrlFromScapiCategory } from '@/lib/seo/scapi-slugs';
import type { SeoUrlContext } from '@/route-paths';
import { createLogger } from '@/lib/logger';

const TOOL_NAME = 'navigate_to_page';
const logger = createLogger({ component: 'navigation-intent' });

// Renders the flat category list as an indented tree so the model sees hierarchy
// without repeating the full breadcrumb on every line. The cache preserves
// depth-first pre-order, so depth is derivable from the number of ' > ' separators.
function formatCategoriesAsTree(categories: NavigationCategory[]): string {
    return categories
        .map((cat) => {
            const depth = (cat.label.match(/ > /g) ?? []).length;
            const indent = '  '.repeat(depth);
            const leafName = cat.label.split(' > ').at(-1) ?? cat.label;
            return `${indent}${cat.id} (${leafName})`;
        })
        .join('\n');
}

/**
 * Runs in parallel with sendMiawMessage — never throws, always returns null on
 * any failure so it cannot break the message send flow.
 *
 * Requires OPENAI_API_KEY. Model is controlled by OPENAI_NAVIGATION_MODEL
 * (default: gpt-6-luna). Works across languages.
 */
export async function detectNavigationIntent(
    text: string,
    categories: NavigationCategory[],
    seoUrlContext: SeoUrlContext,
    currentCategoryId?: string
): Promise<string | null> {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey || categories.length === 0) return null;

    const model = process.env.OPENAI_NAVIGATION_MODEL ?? 'gpt-6-luna';

    logger.info('navigation-intent: sending to model', { model, text, currentCategoryId });

    const client = new OpenAI({ apiKey });
    const categoryTree = formatCategoriesAsTree(categories);

    const currentCategoryLabel = currentCategoryId
        ? (categories.find((c) => c.id === currentCategoryId)?.label ?? currentCategoryId)
        : null;

    let response;
    try {
        response = await client.chat.completions.create({
            model,
            max_completion_tokens: 50,
            // gpt-6-luna (and other reasoning models) require reasoning_effort: 'none'
            // for function calling via Chat Completions
            reasoning_effort: 'none',
            tool_choice: 'auto',
            tools: [
                {
                    type: 'function',
                    function: {
                        name: TOOL_NAME,
                        description:
                            'Call this tool when the user issues an explicit navigation command to a product category (e.g. "show me boots", "take me to men\'s rainwear"). Do not call it for questions or requests that need a text answer.',
                        parameters: {
                            type: 'object',
                            properties: {
                                categoryId: {
                                    type: 'string',
                                    enum: categories.map((c) => c.id),
                                    description: 'The category ID to navigate to.',
                                },
                            },
                            required: ['categoryId'],
                        },
                    },
                },
            ],
            messages: [
                {
                    role: 'system',
                    content: [
                        '### Role',
                        `You are a navigation assistant for an online store. Your only job: decide whether to call the ${TOOL_NAME} tool.`,
                        '',
                        ...(currentCategoryLabel
                            ? [
                                  '### Current context',
                                  `The user is currently browsing: ${currentCategoryId} (${currentCategoryLabel})`,
                                  'Stay within the same gender/section unless the user explicitly names a different one.',
                                  'Exception: if no category in the current section matches the user\'s intent (e.g. user asks for "boots" but the current section has no boots subcategory), fall back to the men\'s equivalent.',
                                  '',
                              ]
                            : []),
                        '### When to call the tool',
                        'Call the tool ONLY when the user issues a plain navigation command that names a product category (e.g. "show me men\'s rainwear", "take me to boots", "I want to browse women\'s jackets"). The message must name a category — no question mark, no attribute request, no need for a text answer.',
                        '',
                        '### When NOT to call the tool',
                        'Do not call the tool if the message:',
                        '- contains a question (uses "do you", "can I", "what", "how", "which", "is this", or ends with "?")',
                        '- asks about product attributes: color, variant, size, price, fit, brand, material, availability',
                        '- asks for a recommendation, comparison, or opinion',
                        '- asks about store policies, shipping, returns, or account',
                        '- refers to variants of a product already on screen ("show me different colors", "other options", "more styles")',
                        '- mentions a specific product by name, model, or collection (e.g. "Denali 2 jacket", "Trail Runner Pro", "NF-XL923") — this is a product query, not a category browse',
                        '',
                        'If in doubt, do NOT call the tool.',
                        '',
                        '### Examples',
                        '"show me men\'s rainwear" → CALL tool → men-jackets-rainwear',
                        '"take me to women\'s boots" → CALL tool → women-shoes-boots',
                        '"I want to browse hiking gear" → CALL tool → gear-camping',
                        '"show me different colors" → DO NOT CALL (product attribute, not a category)',
                        '"what\'s the best rain jacket?" → DO NOT CALL (question seeking a recommendation)',
                        '"do you have this in size 10?" → DO NOT CALL (product attribute question)',
                        '"denali 2 jacket" → DO NOT CALL (named product, not a category)',
                        '',
                        '### Rules for picking the category ID',
                        '1. Pick the MOST SPECIFIC (deepest) matching category — never pick a parent when a child fits better.',
                        '2. NEVER switch gender unless the user explicitly names a different gender.',
                        '3. When gender is unspecified, default to men\'s.',
                        '4. If the user\'s intent cannot be satisfied within the current section (e.g. current section is Kids but user asks for boots and Kids has no boots), pick the men\'s equivalent instead of returning nothing.',
                        '5. Footwear has two overlapping trees: prefer men-shoes-* / women-shoes-* over shoes-men-* / shoes-women-* unless the user explicitly says "footwear".',
                        '6. Only pick a top-level L1 category (women, men, kids, footwear, gear, nutrition, electronics) for explicit "browse all of X" requests.',
                        '',
                        '### Available categories',
                        categoryTree,
                    ].join('\n'),
                },
                { role: 'user', content: text },
            ],
        });
    } catch (error) {
        logger.error('navigation-intent: OpenAI API error', { error: String(error), model, text });
        return null;
    }

    const toolCall = response.choices[0]?.message?.tool_calls?.find(
        (tc) => tc.type === 'function' && tc.function.name === TOOL_NAME
    );

    if (!toolCall || toolCall.type !== 'function') {
        logger.info('navigation-intent: no navigation intent detected', {
            text,
            finishReason: response.choices[0]?.finish_reason,
        });
        return null;
    }

    const args = JSON.parse(toolCall.function.arguments) as { categoryId?: string };
    const categoryId = args.categoryId;
    if (!categoryId) return null;

    // Suppress if the user is already on the exact matched category — no point redirecting
    // to the page they are currently viewing.
    if (currentCategoryId && currentCategoryId === categoryId) {
        logger.info('navigation-intent: suppressed — already on matched category', {
            text,
            categoryId,
            currentCategoryId,
        });
        return null;
    }

    const url = createCategoryUrlFromScapiCategory({ id: categoryId }, seoUrlContext) ?? null;
    logger.info('navigation-intent: navigating', { text, categoryId, url });
    return url;
}
