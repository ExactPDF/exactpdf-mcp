import { z } from 'zod'

// Public validation messages predate Zod 4. Apply this per schema/check;
// changing global Zod configuration would also affect the SDKs' own parsers.
export const validationError: z.core.$ZodErrorMap = (issue) => {
    const input = issue.input
    const received = input === null ? 'null'
        : Array.isArray(input) ? 'array'
            : typeof input === 'number' && Number.isNaN(input) ? 'nan' : typeof input
    switch (issue.code) {
        case 'invalid_type':
            return input === undefined ? 'Required'
                : `Expected ${issue.expected === 'record' ? 'object' : issue.expected}, received ${received}`
        case 'invalid_value': {
            const expected = issue.values.map(value => typeof value === 'string' ? `'${value}'` : String(value)).join(' | ')
            if (input === undefined) return 'Required'
            if (typeof input !== 'string') return `Expected ${expected}, received ${received}`
            return `Invalid enum value. Expected ${expected}, received '${input}'`
        }
        case 'invalid_format':
            return issue.format === 'regex' ? 'Invalid' : `Invalid ${issue.format === 'guid' ? 'uuid' : issue.format}`
        case 'too_small':
            if (issue.origin === 'array') return `Array must contain ${issue.inclusive ? 'at least' : 'more than'} ${issue.minimum} element(s)`
            if (issue.origin === 'string') return `String must contain ${issue.inclusive ? 'at least' : 'over'} ${issue.minimum} character(s)`
            if (issue.origin === 'number') return `Number must be ${issue.inclusive ? 'greater than or equal to' : 'greater than'} ${issue.minimum}`
            return undefined
        case 'too_big':
            if (issue.origin === 'array') return `Array must contain ${issue.inclusive ? 'at most' : 'less than'} ${issue.maximum} element(s)`
            if (issue.origin === 'string') return `String must contain ${issue.inclusive ? 'at most' : 'under'} ${issue.maximum} character(s)`
            if (issue.origin === 'number') return `Number must be ${issue.inclusive ? 'less than or equal to' : 'less than'} ${issue.maximum}`
            return undefined
        case 'invalid_union':
            return 'Invalid input'
        default:
            return undefined
    }
}

// Zod 4's .int() adds a safe-integer bound. Retain the existing acceptance
// range and advertised JSON Schema type for these MCP numeric inputs.
export const validationInteger = () => z.number({ error: validationError })
    .refine(Number.isInteger, { error: 'Expected integer, received float' })
    .meta({ type: 'integer' })

// Length checks otherwise also run on strings supplied to an array schema.
export const validationArrayLength = {
    error: validationError,
    when: ({ value }: { value: unknown }) => Array.isArray(value),
}
