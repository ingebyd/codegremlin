# Image generation

- `image_generate` makes a picture on a local image server (ComfyUI or Draw Things), saves it in the session's images and shows it in the chat. Write the prompt in English: subject, style, light, composition. 1024x1024 suits most models, 512x512 older SD 1.5 ones.
- No server answers: `image_servers` lists the installed ones, `image_server_start` starts one. Draw Things answers only while the user keeps its HTTP API on.
- `image_models` lists the models; pass one as `model`. Code Gremlin never downloads models: if there are none, tell the user.
- To use the picture in the project or on the canvas, copy the file from the path in the result.
- `image_free` unloads ComfyUI's models when the user needs the memory back; `image_server_stop` stops a server you started.
