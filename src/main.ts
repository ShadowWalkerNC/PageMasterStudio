import "./app.css";
import "./styles/shelf.css";
import "./styles/reader.css";
import "./styles/reader-themes.css";
import "./styles/animations.css";
import { mount } from "svelte";
import App from "./App.svelte";

const target = document.getElementById("app");
if (!target) throw new Error("Missing #app root element");

mount(App, { target });
