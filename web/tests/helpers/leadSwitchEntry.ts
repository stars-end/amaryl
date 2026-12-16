// Test entry: bundle LeadSwitch's pure helpers (LeadSwitch.tsx imports react + lucide,
// which node's type stripping cannot load) via loadTsx.
export { showLeadView } from '../../src/sessions/LeadSwitch.tsx'
