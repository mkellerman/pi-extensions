# pi-modelx

A searchable Pi model picker with persistent visibility controls.

## Usage

```text
/modelx
/modelx provider/model
```

Inside the picker:

```text
↑/↓ move   Enter select   x hide/show   Tab visible/all   Esc cancel
```

Hidden models are dimmed using Pi's theme and recorded in `~/.pi/agent/modelx.json`. The file contains only model IDs the user has hidden.

Modelx reapplies hidden state when Pi starts and before model or login screens refresh the local catalogue.
