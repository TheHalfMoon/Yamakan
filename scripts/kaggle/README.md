# Kaggle notebooks

Each folder is one model's notebook script (`run.py`). Yamakan sends a run itself when
`YAMAKAN_KAGGLE_CLI` and `YAMAKAN_KAGGLE_USERNAME` are set: it writes the notebook's metadata from
that username at the time it sends, and does not read the `kernel-metadata.json` files here.

Those files are for a run by hand. They name no account: put your Kaggle username in place of
`YOUR_KAGGLE_USERNAME` in the folder's `kernel-metadata.json`, then push that folder with the Kaggle
CLI. The notebook stays private. Bring its video and receipt into a project from Create.
