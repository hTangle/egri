import { fileURLToPath } from 'node:url'

process.env.EGRI_REVIEW_PLUGIN = fileURLToPath(new URL('./review.mjs', import.meta.url))
process.env.EGRI_ENVIRONMENT_PLUGIN = fileURLToPath(new URL('./environment.mjs', import.meta.url))
