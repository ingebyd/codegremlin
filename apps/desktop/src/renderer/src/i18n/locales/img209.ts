// Strings of IMG-209: ComfyUI's models in «Картинки» of the settings (checkpoints and diffusion models, by kind).
// Spread into ru.ts and en.ts under a key of their own.

export const img209Ru = {
  settingsImageModels: {
    title: "Модели ComfyUI",
    titleAt: "Модели ComfyUI на {{url}}",
    empty: "В ComfyUI нет моделей для картинок: положите чекпойнт в models/checkpoints или Flux 2 Klein в models/diffusion_models. Code Gremlin не скачивает модели",
    checkpoint: "чекпойнт",
    diffusion: "диффузионная модель",
    unsupported: "агент её пока не использует",
  },
};

export const img209En: typeof img209Ru = {
  settingsImageModels: {
    title: "ComfyUI models",
    titleAt: "ComfyUI models at {{url}}",
    empty: "ComfyUI has no image models: put a checkpoint into models/checkpoints or Flux 2 Klein into models/diffusion_models. Code Gremlin does not download models",
    checkpoint: "checkpoint",
    diffusion: "diffusion model",
    unsupported: "the agent does not use it yet",
  },
};
