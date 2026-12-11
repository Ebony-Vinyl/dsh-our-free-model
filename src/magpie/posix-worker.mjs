import { check, launch } from './launcher-worker.mjs'
import { servePosixSupervisor } from './posix-supervisor.mjs'

servePosixSupervisor({ launch, check })
