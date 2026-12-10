FROM mambaorg/micromamba:2.3.2
COPY --chown=$MAMBA_USER:$MAMBA_USER environment.yml /tmp/environment.yml
RUN micromamba install -y -n base -f /tmp/environment.yml && micromamba clean --all --yes
COPY --chown=$MAMBA_USER:$MAMBA_USER extract.py /app/extract.py
COPY --chown=$MAMBA_USER:$MAMBA_USER camera_metadata.py /app/camera_metadata.py
COPY --chown=$MAMBA_USER:$MAMBA_USER products.py /app/products.py
COPY --chown=$MAMBA_USER:$MAMBA_USER products_vector.py /app/products_vector.py
COPY --chown=$MAMBA_USER:$MAMBA_USER products_maxar.py /app/products_maxar.py
COPY --chown=$MAMBA_USER:$MAMBA_USER products_dimap.py /app/products_dimap.py
ENV PYTHONDONTWRITEBYTECODE=1 PROJ_NETWORK=OFF GDAL_DISABLE_READDIR_ON_OPEN=EMPTY_DIR
WORKDIR /app
CMD ["python", "/app/extract.py"]
