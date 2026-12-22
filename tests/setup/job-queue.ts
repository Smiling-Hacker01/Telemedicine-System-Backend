/**
 * Every test file starts with a recording job queue: emails and other jobs
 * the API asks for are validated and recorded (see tests/helpers/jobs.ts)
 * instead of piling up in Redis with no worker. A test that needs the real
 * queue installs its own with setJobQueue.
 */
import { setJobQueue } from "../../src/infrastructure/jobs/job-queue.js";
import { RecordingJobQueue } from "../helpers/jobs.js";

setJobQueue(new RecordingJobQueue());
