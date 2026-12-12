# Build the web PWA in the existing repository

The spatial canvas needs rapid iteration while Android remains the lightweight offline capture and viewing client for text and voice. Build the Personal OS as a web PWA first, sharing TypeScript domain logic in `packages/core` with the Worker and filtering CI by affected paths to conserve build minutes. Keep native shells and WebXR optional. [Wayfinder #83](https://github.com/2coolchampion/activity-logger/issues/83)
