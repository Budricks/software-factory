export const MODEL_REPO = 'Qwen/Qwen3.6-27B-FP8';
export const MODEL_REVISION = 'a56219b8202864dc6d3e565be5ff1eea01f54cb4';
export const MODEL_ALIAS = 'qwen3.6-27b-fp8';
export const VLLM_IMAGE = 'vllm/vllm-openai:v0.19.0@sha256:d9a5c1c1614c959fde8d2a4d68449db184572528a6055afdd0caf1e66fb51504';
// Öffentlicher Testmarker, kein Zugang. Im Runner werden keine Modell- oder Verwaltungsgeheimnisse angenommen.
export const SIMULATION_KEY = 'simulation-kein-echter-zugang';

export type SelfhostedProfile = {
  mode?: 'simulation'; endpoint?: string | null; cloudId?: null; volumeId?: null; endpointId?: null; liveApproved?: false;
};

export function loopbackOrigin(endpoint: unknown): string {
  // Kein DNS, kein Standardziel, keine Zugangsdaten, kein Pfad/Query, nur eine explizite lokale Portfreigabe.
  if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint) || Number(endpoint.split(':').at(-1)) > 65535) {
    throw new Error('Selfhosting benötigt eine explizite lokale Origin http://127.0.0.1:<port>.');
  }
  return endpoint;
}

export function simulationEndpoint(p: SelfhostedProfile | undefined): string {
  if ((p?.mode !== undefined && p.mode !== 'simulation') || p?.cloudId != null || p?.volumeId != null || p?.endpointId != null ||
      (p?.liveApproved !== undefined && p.liveApproved !== false)) {
    throw new Error('Echtbetrieb gesperrt: dieses Profil unterstützt ausschließlich Simulation ohne Cloud-IDs.');
  }
  return loopbackOrigin(p?.endpoint);
}
