import { resolve } from 'node:path';
import { runVoiceCaptureChild } from './platform/win32-x64/VoiceCaptureChild';

runVoiceCaptureChild(resolve(__dirname, '../../..'), process.argv.slice(2));
