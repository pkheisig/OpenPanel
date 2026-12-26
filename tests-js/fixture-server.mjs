import { servePanel } from '../scripts/openpanel-tools.mjs'
import { fixture } from './panel-fixtures.mjs'

await servePanel(() => fixture(process.argv[2]))
