/** The controller Worker's entry: the deployment's `make-it-so.jsonc`, validated at build time by `src/vite.ts`. */
import config from 'virtual:make-it-so/config'
import { createApp } from './app'

export default createApp(config)
