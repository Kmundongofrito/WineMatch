// Constantes globais
const API_URL = "https://winematch-api.gianemolo.workers.dev/";

// IAs gratuitas usadas em "corrida". A ordem é só a preferência inicial:
// depois o site aprende qual está mais rápida e passa a começar por ela.
// "visao" indica se o modelo aceita foto (scanner). Os modelos precisam
// estar na lista MODELOS do worker.js.
const PROVEDORES = [
    { id: "gemini",   modelo: "gemini-3.6-flash",                           visao: true  },
    { id: "groq",     modelo: "openai/gpt-oss-120b",                        visao: false },
    { id: "cerebras", modelo: "gpt-oss-120b",                               visao: false },
    { id: "mistral",  modelo: "mistral-small-latest",                       visao: true  },
    { id: "groq",     modelo: "meta-llama/llama-4-scout-17b-16e-instruct",  visao: true  },
    { id: "gemini",   modelo: "gemini-3.5-flash",                           visao: true  },
    { id: "gemini",   modelo: "gemini-3.1-flash-lite",                      visao: true  }
];

const ATRASO_PROXIMA_MS = 2500;   // se a IA atual não responder nesse tempo, chama a próxima em paralelo
const TIMEOUT_TOTAL_MS = 30000;   // desiste de tudo depois disso
const STATS_KEY = "winematch_ia_stats";

// Guarda no navegador o tempo médio de cada IA e quem falhou há pouco
const statsIA = {
    ler() {
        try { return JSON.parse(localStorage.getItem(STATS_KEY)) || {}; } catch { return {}; }
    },
    salvar(stats) {
        try { localStorage.setItem(STATS_KEY, JSON.stringify(stats)); } catch { /* sem localStorage, segue sem histórico */ }
    },
    chave(p) {
        return `${p.id}/${p.modelo}`;
    },
    sucesso(p, ms) {
        const stats = this.ler();
        const item = stats[this.chave(p)] || {};
        item.media = item.media == null ? ms : item.media * 0.7 + ms * 0.3;
        item.offAte = 0;
        stats[this.chave(p)] = item;
        this.salvar(stats);
    },
    falha(p, status) {
        const stats = this.ler();
        const item = stats[this.chave(p)] || {};
        // chave/modelo inválido: descansa mais tempo; limite/instabilidade: 1 minuto
        const descanso = [401, 403, 404].includes(status) ? 10 * 60000 : 60000;
        item.offAte = Date.now() + descanso;
        stats[this.chave(p)] = item;
        this.salvar(stats);
    },
    // Mais rápida primeiro; quem ainda não tem histórico segue a ordem da lista
    ordenar(lista) {
        const stats = this.ler();
        const agora = Date.now();
        const pontuar = (p, i) => stats[this.chave(p)]?.media ?? 1500 + i * 100;
        const livres = lista.filter((p) => !(stats[this.chave(p)]?.offAte > agora));
        const base = livres.length ? livres : lista;
        return base
            .map((p, i) => ({ p, nota: pontuar(p, i) }))
            .sort((a, b) => a.nota - b.nota)
            .map((x) => x.p);
    }
};

function escapeHtml(valor) {
    const div = document.createElement("div");
    div.textContent = String(valor ?? "");
    return div.innerHTML;
}

// Controlador principal da aplicação
class WineMatchApp {
    constructor() {
        this.imagemAnexada = null; // Guarda o base64 da foto anexada
        this.cameraStream = null;
        this.modoBusca = null;    // null = ainda não sei | "prato" busca vinhos | "vinho" busca pratos
        this.cacheTipoTexto = new Map();      // lembra se um texto digitado é vinho ou prato
        this.pratoAtual = "";                 // prato da última busca "prato -> vinho"
        this.vinhosSugeridos = [];            // vinhos já mostrados para esse prato
        this.cacheOutrosVinhos = null;        // alternativas já carregadas para esse prato
        this.vinhoPesquisado = null;          // vinho da última busca "vinho -> pratos"
        this.cacheDetalhesPrato = new Map();  // evita chamar a IA de novo para o mesmo prato
        this.filtrosAtuais = null;            // filtros usados na última busca por prato
    }

    init() {
        this.initAgeVerification();
        this.initLogo();
       // this.initLoginDrawer();
        this.initScannerModal();
        this.initDetailsModal();
        this.initSommelierSearch();
        this.initTeclado();
    }

    // Clicar na logo recarrega a página (e volta ao topo, sem "#" na URL)
    initLogo() {
        document.querySelectorAll("#main-header .logo a").forEach((link) => {
            link.addEventListener("click", (e) => {
                e.preventDefault();
                this.fecharCamera();
                // Sem isso o navegador volta para onde a pessoa estava rolando
                if ("scrollRestoration" in history) history.scrollRestoration = "manual";
                window.scrollTo({ top: 0, left: 0, behavior: "instant" });
                history.replaceState(null, "", window.location.pathname + window.location.search);
                window.location.reload();
            });
        });
    }

    initTeclado() {
        document.addEventListener("keydown", (e) => {
            if (e.key !== "Escape") return;
            document.querySelectorAll(".modal-overlay.open, .login-drawer-overlay.open").forEach((el) => el.classList.remove("open"));
            document.body.classList.remove("modal-open");
            this.fecharCamera();
        });
    }

    // 1. Verificação de Idade
    initAgeVerification() {
        const ageModal = document.getElementById("age-modal");
        const btnYes = document.getElementById("btn-age-yes");
        const btnNo = document.getElementById("btn-age-no");

        const isVerified = localStorage.getItem("winematch_age_verified");

        if (isVerified === "true") {
            ageModal.classList.add("hidden");
        } else {
            document.body.classList.add("modal-open");
        }

        btnYes.addEventListener("click", () => {
            localStorage.setItem("winematch_age_verified", "true");
            ageModal.classList.add("hidden");
            document.body.classList.remove("modal-open");
        });

        btnNo.addEventListener("click", () => {
            window.location.href = "https://www.google.com";
        });
    }

    // 3. Câmera / Anexo de Foto
    initScannerModal() {
        const scannerModal = document.getElementById("scanner-modal");
        const btnOpen = document.getElementById("btn-scan-label");
        const btnClose = document.getElementById("btn-close-scanner");
        const btnTrigger = document.getElementById("btn-trigger-scan");
        const btnGallery = document.getElementById("btn-scan-gallery");
        const fileInput = document.getElementById("scanner-file");
        const video = document.getElementById("scanner-video");
        const placeholder = document.getElementById("scanner-placeholder");

        // Volta para o estado inicial: câmera ligada
        const prepararCamera = async () => {
            const ligou = await this.abrirCamera(video);
            video.classList.toggle("hidden", !ligou);
            placeholder.classList.toggle("hidden", ligou);

            if (!ligou) {
                this.mostrarAviso("Não consegui abrir a câmera. Você pode selecionar uma foto pelo botão abaixo.");
            }
        };

        const openScanner = () => {
            scannerModal.classList.add("open");
            document.body.classList.add("modal-open");
            prepararCamera();
        };

        const closeScanner = () => {
            this.fecharCamera();
            scannerModal.classList.remove("open");
            document.body.classList.remove("modal-open");
        };

        // Recebe a foto, anexa na barra de busca e fecha o modal para o usuário poder digitar
        const concluirCaptura = (fotoBase64) => {
            this.anexarImagem(fotoBase64);
            closeScanner();
            document.getElementById("food-input").focus();
        };

        btnOpen.addEventListener("click", openScanner);
        btnClose.addEventListener("click", closeScanner);

        scannerModal.addEventListener("click", (e) => {
            if (e.target === scannerModal) closeScanner();
        });

        // Botão principal: com a câmera ligada tira a foto; sem câmera abre o seletor do celular
        btnTrigger.addEventListener("click", () => {
            if (!this.cameraStream) {
                fileInput.click();
                return;
            }

            // A câmera pode estar ligada mas ainda sem o primeiro quadro
            if (!video.videoWidth || !video.videoHeight) {
                this.mostrarAviso("A câmera ainda está iniciando. Tente de novo em um instante.");
                return;
            }

            concluirCaptura(this.capturarFoto(video));
        });

        btnGallery.addEventListener("click", () => fileInput.click());

        fileInput.addEventListener("change", async () => {
            const arquivo = fileInput.files[0];
            fileInput.value = "";
            if (!arquivo) return;

            try {
                const fotoBase64 = await this.arquivoParaBase64(arquivo);
                concluirCaptura(fotoBase64);
            } catch (error) {
                console.error("Erro ao abrir a imagem:", error);
                this.mostrarAviso("Não consegui abrir essa imagem.");
            }
        });
    }

    anexarImagem(fotoBase64) {
        this.imagemAnexada = fotoBase64;
        const previewBox = document.getElementById("attached-image-preview");
        const thumb = document.getElementById("attached-image-thumb");
        const foodInput = document.getElementById("food-input");

        thumb.src = fotoBase64;
        previewBox.classList.remove("hidden");
        foodInput.placeholder = "Adicione um detalhe (opcional)";
    }

    removerImagem() {
        this.imagemAnexada = null;
        const previewBox = document.getElementById("attached-image-preview");
        const thumb = document.getElementById("attached-image-thumb");
        const foodInput = document.getElementById("food-input");

        thumb.src = "";
        previewBox.classList.add("hidden");
        foodInput.placeholder = "Digite um prato ou um vinho. Ex: risoto de cogumelos, Malbec";
    }

    // Liga a câmera traseira (no PC usa a webcam) e mostra no <video>
    async abrirCamera(video) {
        this.fecharCamera();

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            return false;
        }

        try {
            this.cameraStream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: "environment" } },
                audio: false
            });
            video.srcObject = this.cameraStream;
            await video.play();
            return true;
        } catch (error) {
            console.warn("Câmera indisponível:", error);
            this.fecharCamera();
            return false;
        }
    }

    // Desliga a câmera (senão a luzinha continua acesa)
    fecharCamera() {
        if (this.cameraStream) {
            this.cameraStream.getTracks().forEach((track) => track.stop());
            this.cameraStream = null;
        }
        const video = document.getElementById("scanner-video");
        if (video) video.srcObject = null;
    }

    // Desenha o quadro atual do vídeo num canvas e devolve a foto em base64
    capturarFoto(video) {
        return this.desenharNoCanvas(video, video.videoWidth, video.videoHeight);
    }

    // Lê uma imagem escolhida na galeria
    arquivoParaBase64(arquivo) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(arquivo);
            const img = new Image();
            img.onload = () => {
                const foto = this.desenharNoCanvas(img, img.naturalWidth, img.naturalHeight);
                URL.revokeObjectURL(url);
                resolve(foto);
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error("Imagem inválida"));
            };
            img.src = url;
        });
    }

    // Reduz a foto para no máximo 1024px no lado maior, para o envio ser rápido
    desenharNoCanvas(origem, largura, altura) {
        const canvas = document.getElementById("scanner-canvas");
        const escala = Math.min(1, 1024 / Math.max(largura, altura));
        canvas.width = Math.round(largura * escala);
        canvas.height = Math.round(altura * escala);
        canvas.getContext("2d").drawImage(origem, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL("image/jpeg", 0.8);
    }

    // Descobre se o texto digitado é um vinho ou um prato. Se não conseguir, assume prato.
    async classificarTexto(texto) {
        const chave = texto.toLowerCase();
        if (this.cacheTipoTexto.has(chave)) return this.cacheTipoTexto.get(chave);

        const prompt = `
            Classifique o texto digitado por um usuário de um site de harmonização de vinhos:
            "${texto}"

            - "vinho": nome de um vinho, rótulo, produtor, uva ou estilo de vinho (ex: "Malbec", "Casillero del Diablo Cabernet", "espumante brut", "Chianti Classico")
            - "prato": comida, ingrediente, refeição ou ocasião gastronômica (ex: "picanha", "jantar romântico"). Um prato que apenas usa vinho como ingrediente (ex: "coq au vin") continua sendo "prato".
            - "outro": qualquer outra coisa

            Responda EXCLUSIVAMENTE um objeto JSON válido, sem texto extra nem blocos markdown:
            {
              "tipo": "vinho, prato ou outro",
              "nome": "Se vinho: o nome do vinho com a grafia corrigida. Caso contrário: vazio"
            }
        `;

        let resultado = { tipo: "prato", nome: "" };
        try {
            const leitura = await this.chamarIA(prompt);
            if (leitura && leitura.tipo === "vinho") {
                resultado = { tipo: "vinho", nome: String(leitura.nome || "").trim() };
            }
        } catch (error) {
            console.warn("Não deu para classificar o texto, seguindo como prato:", error.message);
            return resultado; // não guarda no cache: tenta de novo na próxima
        }

        this.cacheTipoTexto.set(chave, resultado);
        return resultado;
    }

    // Pergunta para a IA o que aparece na foto
    async analisarImagem(fotoBase64) {
        const prompt = `
            Você é um Sommelier. Analise a foto enviada pelo usuário e classifique o que aparece:
            - "vinho": garrafa ou rótulo de vinho
            - "prato": comida ou prato pronto
            - "outro": qualquer outra coisa, ou uma foto desfocada/escura demais para ler

            Leia apenas o que estiver visível. Não invente produtor, uva ou safra que não aparecem na imagem.
            Se só der para identificar o estilo (ex: um tinto Malbec sem rótulo legível), use um nome genérico.

            Responda EXCLUSIVAMENTE um objeto JSON válido, sem texto extra nem blocos markdown, com esta estrutura:
            {
              "tipo": "vinho, prato ou outro",
              "nome": "Se vinho: nome com produtor, uva e safra quando legíveis. Se prato: nome do prato. Se outro: vazio",
              "observacao": "Uma frase curta explicando o que você viu ou por que não deu para identificar"
            }
        `;

        const base64 = fotoBase64.split(",")[1];
        return this.chamarIA(prompt, base64);
    }

    // Manda o pedido para várias IAs gratuitas e devolve o JSON da primeira que responder.
    // Começa pela mais rápida até agora; se ela demorar ou falhar, chama a próxima sem desistir da anterior.
    chamarIA(prompt, imagemBase64 = null) {
        const candidatos = statsIA.ordenar(PROVEDORES.filter((p) => !imagemBase64 || p.visao));

        return new Promise((resolve, reject) => {
            const controllers = [];
            const timers = [];
            const lancados = new Set();
            let finalizado = false;
            let falhas = 0;

            const encerrar = () => {
                timers.forEach(clearTimeout);
                controllers.forEach((c) => c.abort());
            };

            timers.push(setTimeout(() => {
                if (finalizado) return;
                finalizado = true;
                encerrar();
                reject(new Error("As IAs demoraram demais para responder. Tente novamente em instantes."));
            }, TIMEOUT_TOTAL_MS));

            const lancar = (i) => {
                if (finalizado || i >= candidatos.length || lancados.has(i)) return;
                lancados.add(i);

                const provedor = candidatos[i];
                const controller = new AbortController();
                controllers.push(controller);
                const inicio = performance.now();

                // Se esta IA demorar, a próxima já entra na corrida
                timers.push(setTimeout(() => lancar(i + 1), ATRASO_PROXIMA_MS));

                this.consultarProvedor(provedor, prompt, imagemBase64, controller.signal)
                    .then((resultado) => {
                        if (finalizado) return;
                        finalizado = true;
                        statsIA.sucesso(provedor, performance.now() - inicio);
                        console.info(`Resposta de ${provedor.id}/${provedor.modelo} em ${Math.round(performance.now() - inicio)} ms`);
                        encerrar();
                        resolve(resultado);
                    })
                    .catch((erro) => {
                        if (finalizado) return;
                        console.warn(`Falha em ${provedor.id}/${provedor.modelo}:`, erro.message);
                        statsIA.falha(provedor, erro.status);
                        falhas++;

                        if (falhas >= candidatos.length) {
                            finalizado = true;
                            encerrar();
                            reject(new Error("As IAs estão ocupadas no momento. Tente novamente em instantes."));
                        } else {
                            lancar(i + 1);
                        }
                    });
            };

            lancar(0);
        });
    }

    // Pede a resposta de uma IA específica (via Worker) e já valida que veio um JSON
    async consultarProvedor(provedor, prompt, imagemBase64, signal) {
        const response = await fetch(API_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                provedor: provedor.id,
                modelo: provedor.modelo,
                prompt,
                imagem: imagemBase64
            }),
            signal
        });

        if (!response.ok) {
            const erro = new Error(`HTTP ${response.status}`);
            erro.status = response.status;
            throw erro;
        }

        const data = await response.json();
        const bruto = String(data.texto || "").replace(/```json/gi, "").replace(/```/g, "").trim();
        const abre = bruto.indexOf("{");
        const fecha = bruto.lastIndexOf("}");

        if (abre === -1 || fecha === -1) throw new Error("Resposta sem JSON");
        return JSON.parse(bruto.slice(abre, fecha + 1));
    }

    // 4. Modal de Detalhes e Troca de Abas
    initDetailsModal() {
        const detailsModal = document.getElementById("details-modal");
        const btnOpen = document.getElementById("btn-open-details");
        const btnClose = document.getElementById("btn-close-details");
        const tabBtns = detailsModal.querySelectorAll(".tab-btn");

        if (btnOpen) {
            btnOpen.addEventListener("click", () => this.abrirModalDetalhes());
        }

        const closeDetails = () => {
            detailsModal.classList.remove("open");
            document.body.classList.remove("modal-open");
        };

        btnClose.addEventListener("click", closeDetails);
        detailsModal.addEventListener("click", (e) => {
            if (e.target === detailsModal) closeDetails();
        });

        tabBtns.forEach((btn) => {
            btn.addEventListener("click", () => this.selecionarAba(btn.getAttribute("data-tab")));
        });
    }

    // Mostra a aba pedida (recipe, service ou comparison) e esconde as outras
    selecionarAba(nome) {
        document.querySelectorAll("#details-modal .tab-btn").forEach((b) => {
            b.classList.toggle("active", b.getAttribute("data-tab") === nome);
        });
        document.querySelectorAll("#details-modal .tab-pane").forEach((p) => {
            p.classList.toggle("active", p.id === `tab-${nome}`);
        });
    }

    abrirModalDetalhes() {
        const modal = document.getElementById("details-modal");
        modal.classList.add("open");
        document.body.classList.add("modal-open");
        modal.scrollTop = 0;
        const card = modal.querySelector(".modal-card");
        if (card) card.scrollTop = 0;
    }

    // Ajusta o modal para o modo "vinho" (resultado normal) ou "prato" (com receita)
    configurarModal(modo) {
        const ehPrato = modo === "prato";
        const abaReceita = document.querySelector('#details-modal .tab-btn[data-tab="recipe"]');
        if (abaReceita) abaReceita.hidden = !ehPrato;

        document.getElementById("modal-wine-sub").hidden = !ehPrato;
        document.getElementById("modal-price-label").textContent = ehPrato ? "Preço médio do vinho:" : "Preço médio estimado:";
        document.getElementById("modal-prices-title").textContent = ehPrato ? "Onde comprar o vinho" : "Hub de Comparação de Preços";

        const icone = document.getElementById("modal-icon");
        icone.classList.toggle("fa-wine-bottle", !ehPrato);
        icone.classList.toggle("fa-utensils", ehPrato);

        this.selecionarAba(ehPrato ? "recipe" : "service");
    }

    // 5. Conexão de Eventos de Busca
    initSommelierSearch() {
        const searchBtn = document.getElementById("sommelier-btn");
        const foodInput = document.getElementById("food-input");
        const copyBtn = document.getElementById("btn-copy-result");
        const btnRemoveImg = document.getElementById("btn-remove-image");

        searchBtn.addEventListener("click", () => this.consultarSommelier());
        foodInput.addEventListener("input", () => { this.modoBusca = null; });
        foodInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") this.consultarSommelier();
        });

        this.initFiltros();

        if (btnRemoveImg) {
            btnRemoveImg.addEventListener("click", () => this.removerImagem());
        }

        document.querySelectorAll(".chip-prato").forEach((chip) => {
            chip.addEventListener("click", () => {
                this.removerImagem();
                foodInput.value = chip.textContent.trim();
                this.modoBusca = "prato";
                this.consultarSommelier();
            });
        });

        copyBtn.addEventListener("click", () => this.copiarHarmonizacao());

        const btnOutros = document.getElementById("btn-other-wines");
        if (btnOutros) btnOutros.addEventListener("click", () => this.alternarOutrosVinhos());
    }

    // ---------- Filtros (preço digitado + suavidez, tanino e acidez por opção) ----------
    initFiltros() {
        const preco = document.getElementById("filtro-preco");
        const selects = ["filtro-suavidez", "filtro-tanino", "filtro-acidez"].map((id) => document.getElementById(id));
        const btnLimpar = document.getElementById("btn-limpar-filtros");
        if (!preco || selects.some((s) => !s)) return;

        // No campo de preço só entram números, vírgula e ponto
        preco.addEventListener("input", () => {
            preco.value = preco.value.replace(/[^\d.,]/g, "");
            this.atualizarBotaoLimpar();
        });
        preco.addEventListener("keydown", (e) => {
            if (e.key === "Enter") this.consultarSommelier();
        });
        selects.forEach((s) => s.addEventListener("change", () => this.atualizarBotaoLimpar()));

        if (btnLimpar) {
            btnLimpar.addEventListener("click", () => {
                preco.value = "";
                selects.forEach((s) => { s.value = ""; });
                this.atualizarBotaoLimpar();
            });
        }
    }

    // O botão "Limpar filtros" só aparece quando há algum filtro preenchido
    atualizarBotaoLimpar() {
        const btnLimpar = document.getElementById("btn-limpar-filtros");
        if (!btnLimpar) return;
        const algum = document.getElementById("filtro-preco").value.trim() !== ""
            || ["filtro-suavidez", "filtro-tanino", "filtro-acidez"].some((id) => document.getElementById(id).value !== "");
        btnLimpar.hidden = !algum;
    }

    // Lê os filtros da tela. Aceita 100, 89,90, 89.90 e 1.200,50
    lerFiltros() {
        const campoPreco = document.getElementById("filtro-preco");
        const bruto = campoPreco ? campoPreco.value.trim() : "";
        let preco = null;
        let precoInvalido = false;

        if (bruto) {
            let limpo = bruto;
            if (limpo.includes(",")) {
                limpo = limpo.replace(/\./g, "").replace(",", ".");
            } else if (/^\d{1,3}(\.\d{3})+$/.test(limpo)) {
                limpo = limpo.replace(/\./g, "");
            }
            const valor = Number(limpo);
            if (Number.isFinite(valor) && valor > 0) preco = valor;
            else precoInvalido = true;
        }

        const pegar = (id) => {
            const el = document.getElementById(id);
            return el ? el.value : "";
        };

        return {
            preco,
            precoInvalido,
            suavidez: pegar("filtro-suavidez"),
            tanino: pegar("filtro-tanino"),
            acidez: pegar("filtro-acidez")
        };
    }

    // Transforma os filtros em instruções para a IA (vazio se nenhum filtro foi usado)
    textoFiltros(filtros, varios = false) {
        if (!filtros) return "";

        const regras = [];
        if (filtros.preco) {
            const valor = filtros.preco.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            regras.push(`- Preço: no máximo R$ ${valor}. O "preco_medio"${varios ? "" : " e os preços das lojas"} devem ficar dentro desse limite.`);
        }
        if (filtros.suavidez) regras.push(`- Suavidez: ${filtros.suavidez} (seco, meio seco ou suave, conforme o açúcar residual).`);
        if (filtros.tanino) regras.push(`- Tanino: ${filtros.tanino}.`);
        if (filtros.acidez) regras.push(`- Acidez: ${filtros.acidez}.`);
        if (!regras.length) return "";

        const aviso = varios ? "no campo \"motivo\"" : "no campo \"harmonizacao\"";
        return `
            FILTROS ESCOLHIDOS PELO USUÁRIO (${varios ? "todos os vinhos sugeridos" : "o vinho sugerido"} devem respeitar todos):
            ${regras.join("\n            ")}
            Se for impossível atender a todos ao mesmo tempo, escolha a opção mais próxima e avise ${aviso} qual filtro não foi atendido por completo.
        `;
    }

    // Busca a harmonização com a IA (aceita texto, foto ou ambos)
    async consultarSommelier() {
        const input = document.getElementById("food-input").value.trim();
        const temImagem = Boolean(this.imagemAnexada);
        const searchBtn = document.getElementById("sommelier-btn");
        const loading = document.getElementById("sommelier-loading");
        const resultCard = document.getElementById("sommelier-result");
        const foodsCard = document.getElementById("wine-foods-result");
        const loadingTitle = document.getElementById("sommelier-loading-title");

        if (!input && !temImagem) {
            this.mostrarAviso("Digite um prato ou anexe uma foto para buscar a harmonização.");
            return;
        }

        const filtros = this.lerFiltros();
        if (filtros.precoInvalido) {
            this.mostrarAviso("Digite o preço máximo só com números. Ex: 100 ou 89,90.");
            return;
        }
        // Filtros diferentes da busca anterior: as alternativas guardadas não valem mais
        if (JSON.stringify(filtros) !== JSON.stringify(this.filtrosAtuais)) {
            this.pratoAtual = "";
        }
        this.filtrosAtuais = filtros;

        searchBtn.disabled = true;
        loading.style.display = "block";
        resultCard.style.display = "none";
        foodsCard.style.display = "none";

        document.getElementById("results-section").classList.add("active");
        document.getElementById("results-section").scrollIntoView({ behavior: "smooth" });

        try {
            let alvoBusca = input;
            let modo = this.modoBusca;

            // Texto sem foto: descobre se o usuário digitou um vinho ou um prato
            if (!temImagem && !modo) {
                loadingTitle.textContent = "Entendendo o seu pedido...";
                const leitura = await this.classificarTexto(input);
                modo = leitura.tipo;
                if (modo === "vinho" && leitura.nome) alvoBusca = leitura.nome;
            }

            // Se houver imagem anexada, primeiro identifica o que está na foto considerando o texto digitado
            if (temImagem) {
                loadingTitle.textContent = "Analisando a imagem enviada...";
                const leitura = await this.analisarImagem(this.imagemAnexada);

                if (!["vinho", "prato"].includes(leitura.tipo) || !leitura.nome) {
                    throw new Error(leitura.observacao || "Não consegui identificar um vinho ou prato nessa foto.");
                }

                modo = leitura.tipo;
                // Combina o que a IA viu na foto com o que o usuário digitou (se digitou algo)
                alvoBusca = input ? `${leitura.nome} (${input})` : leitura.nome;
            }

            loadingTitle.textContent = modo === "vinho"
                ? "Escolhendo os pratos para o seu vinho..."
                : "Escolhendo o vinho para o seu prato...";

            if (modo === "vinho") {
                const resultado = await this.chamarIA(this.montarPromptPratos(alvoBusca));
                this.renderizarPratos(resultado);
            } else {
                const prompt = this.montarPromptVinho(alvoBusca);
                const resultado = await this.chamarIA(prompt);
                this.renderizarResultado(resultado, alvoBusca);
            }
        } catch (error) {
            console.error("Detalhes do erro:", error);
            this.mostrarAviso(error.message);
        } finally {
            searchBtn.disabled = false;
            loading.style.display = "none";
            if (resultCard.style.display === "none" && foodsCard.style.display === "none") {
                document.getElementById("results-section").classList.remove("active");
            }
        }
    }

    // Prompt principal: o usuário informou um prato (ou foto de prato) e quer o vinho ideal
    montarPromptVinho(alvoBusca, vinhoEscolhido = "") {
        const instrucaoVinho = vinhoEscolhido
            ? `O usuário escolheu este vinho para acompanhar a refeição: "${vinhoEscolhido}". O campo "vinho" DEVE ser esse vinho; explique por que ele combina.`
            : "";

        // Se o usuário já escolheu um vinho específico, os filtros não entram
        const instrucaoFiltros = vinhoEscolhido ? "" : this.textoFiltros(this.filtrosAtuais);

        return `
            Você é um Sommelier e Curador Enogastronômico de alta gastronomia.
            O usuário informou a seguinte refeição ou preferência: "${alvoBusca}".
            ${instrucaoVinho}
            ${instrucaoFiltros}

            AVALIAÇÃO DE CONTEXTO:
            - Verifique se a mensagem do usuário realmente se refere a comida, bebida, restaurante ou gastronomia.
            - Caso o pedido seja sem sentido, ofensivo ou completamente alheio ao universo gastronômico, responda na chave "harmonizacao" orientando educadamente que informe um prato ou ingrediente para harmonização.

            Os preços devem ser estimativas aproximadas do mercado brasileiro, nunca valores oficiais.

            Responda EXCLUSIVAMENTE um objeto JSON válido, sem texto introdutório, notas ou blocos markdown adicionais, com exatamente a seguinte estrutura:
            {
              "vinho": "Nome do vinho sugerido com variedade e região (ex: Catena Zapata Malbec)",
              "harmonizacao": "Explicação detalhada de por que combina sensorialmente e no paladar com o prato",
              "temperatura": "Temperatura ideal de serviço (ex: 16°C a 18°C)",
              "dica_ambiente": "Dica de ambiente, tipo de taça recomendada e estilo da refeição",
              "preco_medio": "Preço médio de mercado no Brasil (ex: R$ 145,00)",
              "categoria_tier": "Classificação (ex: Custo-Benefício, Seleção Especial ou Premium)",
              "tempo_aeracao": "Tempo de aeração/decantação (ex: 30 minutos em decanter ou Não necessita aeração)",
              "playlist": {
                "nome": "Estilo ou nome sugerido para playlist no Spotify (ex: Bossa Nova & Jantar a Dois)",
                "descricao": "Como essa trilha sonora enriquece a experiência sensorial do vinho e do prato"
              },
              "comparacao_lojas": [
                {
                  "loja": "Nome de loja/e-commerce de vinho (ex: Evino)",
                  "inicial": "E",
                  "preco": "R$ 139,90",
                  "destaque": "Melhor Preço",
                  "tipo_badge": "badge-cheapest"
                },
                {
                  "loja": "Nome de outra loja (ex: Wine.com.br)",
                  "inicial": "W",
                  "preco": "R$ 145,00",
                  "destaque": "Frete Grátis",
                  "tipo_badge": "badge-freeship"
                },
                {
                  "loja": "Nome de terceira loja conceituada (ex: Mistral ou Grand Cru)",
                  "inicial": "M",
                  "preco": "R$ 149,90",
                  "destaque": "Safra Premiada",
                  "tipo_badge": "badge-freeship"
                }
              ]
            }
        `;
    }

    // Prompt do caminho inverso: o usuário informou um vinho e quer saber o que servir
    montarPromptPratos(vinho) {
        return `
            Você é um Sommelier e Curador Enogastronômico de alta gastronomia.
            O usuário informou este vinho: "${vinho}".

            Sugira pratos que combinem com ele, pensando em corpo, acidez, taninos e estilo do vinho.
            Se a mensagem não for um vinho, responda no campo "perfil" pedindo educadamente que informe um vinho e deixe "pratos" vazio.

            Responda EXCLUSAMENTE um objeto JSON válido, sem texto introdutório nem blocos markdown, com exatamente esta estrutura:
            {
              "vinho": "Nome do vinho com uva e região quando possível",
              "perfil": "Descrição curta do estilo do vinho (corpo, acidez, taninos, aromas)",
              "temperatura": "Temperatura ideal de serviço (ex: 16°C a 18°C)",
              "pratos": [
                { "nome": "Nome curto do prato", "motivo": "Por que combina com esse vinho" }
              ]
            }

            Sugira de 4 a 5 pratos, de preferência variados (carne, massa, queijo, peixe...).
        `;
    }

    // Mostra a lista de pratos sugeridos para o vinho
    renderizarPratos(resultado) {
        const card = document.getElementById("wine-foods-result");
        const lista = document.getElementById("wf-lista");

        this.vinhoPesquisado = { nome: resultado.vinho || "", temperatura: resultado.temperatura || "" };

        document.getElementById("wf-vinho").textContent = resultado.vinho || "-";
        document.getElementById("wf-perfil").textContent = resultado.perfil || "-";
        document.getElementById("wf-temperatura").textContent = resultado.temperatura || "-";

        lista.innerHTML = "";
        const pratos = Array.isArray(resultado.pratos) ? resultado.pratos : [];

        if (pratos.length === 0) {
            throw new Error(resultado.perfil || "Não consegui sugerir pratos para esse vinho.");
        }

        pratos.forEach((item) => {
            const bloco = document.createElement("div");
            bloco.className = "wm-card";

            const conteudo = document.createElement("div");
            conteudo.className = "wm-card-content";

            const titulo = document.createElement("h4");
            titulo.className = "wf-prato-nome";
            titulo.textContent = item.nome || "-";

            const motivo = document.createElement("p");
            motivo.textContent = item.motivo || "";

            const botao = document.createElement("button");
            botao.type = "button";
            botao.className = "wm-btn-secondary wf-btn-buscar";
            botao.textContent = "Detalhes do prato";
            botao.addEventListener("click", () => this.abrirDetalhesPrato(item, botao));

            conteudo.append(titulo, motivo, botao);
            bloco.appendChild(conteudo);
            lista.appendChild(bloco);
        });

        card.style.display = "block";
    }

    // Abre os detalhes de um prato: receita + vinho (preço, temperatura, playlist)
    async abrirDetalhesPrato(item, botao) {
        const vinho = this.vinhoPesquisado || { nome: "", temperatura: "" };
        const chave = `${vinho.nome}||${item.nome}`;
        let dados = this.cacheDetalhesPrato.get(chave);

        if (!dados) {
            const textoOriginal = botao.textContent;
            botao.disabled = true;
            botao.textContent = "Carregando detalhes...";

            try {
                dados = await this.chamarIA(this.montarPromptDetalhesPrato(item.nome, vinho));
                this.cacheDetalhesPrato.set(chave, dados);
            } catch (error) {
                console.error("Erro ao buscar detalhes do prato:", error);
                this.mostrarAviso(error.message);
                return;
            } finally {
                botao.disabled = false;
                botao.textContent = textoOriginal;
            }
        }

        this.renderizarDetalhesPrato(dados, item, vinho);
        this.abrirModalDetalhes();
    }

    montarPromptDetalhesPrato(prato, vinho) {
        return `
            Você é um Sommelier e Chef de alta gastronomia.
            O usuário pesquisou o vinho "${vinho.nome}" e quer os detalhes do prato "${prato}", que foi sugerido para harmonizar com ele.
            ${vinho.temperatura ? `A temperatura de serviço do vinho já informada ao usuário é "${vinho.temperatura}"; mantenha a mesma.` : ""}

            Os preços devem ser estimativas aproximadas do mercado brasileiro, nunca valores oficiais.
            A receita deve ser prática, com quantidades nos ingredientes e passos curtos e claros.

            Responda EXCLUSIVAMENTE um objeto JSON válido, sem texto introdutório, notas ou blocos markdown, com exatamente esta estrutura:
            {
              "prato": "Nome do prato",
              "descricao": "Duas frases sobre o prato e como ele se encaixa com o vinho",
              "tempo_preparo": "Ex: 45 minutos",
              "porcoes": "Ex: 4 porções",
              "dificuldade": "Fácil, Média ou Difícil",
              "ingredientes": ["500 g de ...", "2 dentes de alho"],
              "modo_preparo": ["Primeiro passo", "Segundo passo"],
              "temperatura": "Temperatura ideal de serviço do vinho (ex: 16°C a 18°C)",
              "tempo_aeracao": "Tempo de aeração/decantação do vinho (ex: 30 minutos em decanter ou Não necessita aeração)",
              "preco_medio": "Preço médio do vinho no Brasil (ex: R$ 145,00)",
              "categoria_tier": "Classificação do vinho (ex: Custo-Benefício, Seleção Especial ou Premium)",
              "playlist": {
                "nome": "Estilo ou nome sugerido para playlist no Spotify",
                "descricao": "Como essa trilha sonora enriquece a experiência do prato com o vinho"
              },
              "comparacao_lojas": [
                { "loja": "Nome de loja/e-commerce de vinho", "inicial": "E", "preco": "R$ 139,90", "destaque": "Melhor Preço", "tipo_badge": "badge-cheapest" },
                { "loja": "Nome de outra loja", "inicial": "W", "preco": "R$ 145,00", "destaque": "Frete Grátis", "tipo_badge": "badge-freeship" },
                { "loja": "Nome de terceira loja conceituada", "inicial": "M", "preco": "R$ 149,90", "destaque": "Safra Premiada", "tipo_badge": "badge-freeship" }
              ]
            }

            Use de 5 a 12 ingredientes e de 4 a 8 passos.
        `;
    }

    // Preenche o modal com a receita do prato e os dados do vinho pesquisado
    renderizarDetalhesPrato(dados, item, vinho) {
        this.configurarModal("prato");

        document.getElementById("modal-wine-tier").textContent = "Prato harmonizado";
        document.getElementById("modal-wine-name").textContent = dados.prato || item.nome || "Prato";
        document.getElementById("modal-wine-sub").textContent = vinho.nome ? `Combina com ${vinho.nome}` : "";
        document.getElementById("modal-wine-price").textContent = dados.preco_medio || "-";

        document.getElementById("modal-recipe-desc").textContent = dados.descricao || "";

        const meta = document.getElementById("modal-recipe-meta");
        meta.innerHTML = "";
        [
            ["fa-clock", dados.tempo_preparo],
            ["fa-users", dados.porcoes],
            ["fa-fire-burner", dados.dificuldade]
        ].forEach(([icone, texto]) => {
            if (!texto) return;
            const chip = document.createElement("span");
            const i = document.createElement("i");
            i.className = `fa-solid ${icone}`;
            chip.append(i, ` ${texto}`);
            meta.appendChild(chip);
        });

        const preencherLista = (id, itens) => {
            const lista = document.getElementById(id);
            lista.innerHTML = "";
            (Array.isArray(itens) ? itens : []).forEach((texto) => {
                const li = document.createElement("li");
                li.textContent = String(texto);
                lista.appendChild(li);
            });
        };
        preencherLista("modal-recipe-ingredients", dados.ingredientes);
        preencherLista("modal-recipe-steps", dados.modo_preparo);

        this.preencherModalComum(dados, vinho.nome, vinho.temperatura);
    }

    // Renderiza Card e alimenta dinamicamente todas as partes do Modal
    renderizarResultado(resultado, pratoBuscado = this.pratoAtual) {
        const resultCard = document.getElementById("sommelier-result");

        // Alternativas: zera se for um prato novo; se for o mesmo prato (vinho escolhido), só acumula o vinho visto
        if (pratoBuscado !== this.pratoAtual || !this.vinhosSugeridos.length) {
            this.vinhosSugeridos = [];
            this.cacheOutrosVinhos = null;
        }
        this.pratoAtual = pratoBuscado;
        if (resultado.vinho) this.vinhosSugeridos.push(resultado.vinho);
        this.limparOutrosVinhos();

        // 1. Informações no Card Principal
        document.getElementById("res-vinho").textContent = resultado.vinho || "-";
        document.getElementById("res-harmonizacao").textContent = resultado.harmonizacao || "-";
        document.getElementById("res-temperatura").textContent = resultado.temperatura || "-";
        document.getElementById("res-dica").textContent = resultado.dica_ambiente || "-";

        // 2. Lateral do Modal de Detalhes (Nome, Preço e Categoria/Tier)
        this.configurarModal("vinho");
        document.getElementById("modal-wine-name").textContent = resultado.vinho || "Vinho Sugerido";
        document.getElementById("modal-wine-price").textContent = resultado.preco_medio || "R$ 120,00";
        document.getElementById("modal-wine-tier").textContent = resultado.categoria_tier || "Seleção Especial";

        // 3 a 5. Serviço, playlist e comparação de preços
        this.preencherModalComum(resultado, resultado.vinho);

        resultCard.style.display = "block";
    }

    // ---------- Outros vinhos que combinam ----------
    limparOutrosVinhos() {
        const lista = document.getElementById("other-wines-list");
        const btn = document.getElementById("btn-other-wines");
        const rotulo = document.getElementById("btn-other-wines-label");
        this.cacheOutrosVinhos = null;
        if (lista) { lista.hidden = true; lista.innerHTML = ""; }
        if (btn) { btn.disabled = false; btn.setAttribute("aria-expanded", "false"); }
        if (rotulo) rotulo.textContent = "Outros vinhos que combinam";
    }

    // Abre/fecha a lista; na primeira vez, pede as alternativas para a IA
    async alternarOutrosVinhos() {
        const lista = document.getElementById("other-wines-list");
        const btn = document.getElementById("btn-other-wines");
        const rotulo = document.getElementById("btn-other-wines-label");

        // Já carregada: só mostra ou esconde
        if (this.cacheOutrosVinhos && lista.children.length) {
            lista.hidden = !lista.hidden;
            btn.setAttribute("aria-expanded", String(!lista.hidden));
            rotulo.textContent = lista.hidden ? "Outros vinhos que combinam" : "Ocultar outros vinhos";
            return;
        }

        btn.disabled = true;
        rotulo.textContent = "Buscando outros vinhos...";

        try {
            const resultado = await this.chamarIA(this.montarPromptOutrosVinhos(this.pratoAtual, this.vinhosSugeridos));
            const vinhos = (Array.isArray(resultado.vinhos) ? resultado.vinhos : []).filter((v) => v && v.vinho);

            if (vinhos.length === 0) throw new Error("Não consegui encontrar outros vinhos agora. Tente novamente.");

            this.cacheOutrosVinhos = vinhos;
            this.renderizarOutrosVinhos(vinhos);
            lista.hidden = false;
            btn.setAttribute("aria-expanded", "true");
            rotulo.textContent = "Ocultar outros vinhos";
        } catch (error) {
            console.error("Erro ao buscar outros vinhos:", error);
            this.mostrarAviso(error.message);
            rotulo.textContent = "Outros vinhos que combinam";
        } finally {
            btn.disabled = false;
        }
    }

    montarPromptOutrosVinhos(prato, jaSugeridos) {
        return `
            Você é um Sommelier e Curador Enogastronômico de alta gastronomia.
            O usuário pediu uma harmonização para: "${prato}".
            Os vinhos abaixo já foram mostrados e NÃO devem se repetir:
            ${jaSugeridos.map((v) => `- ${v}`).join("\n")}

            ${this.textoFiltros(this.filtrosAtuais, true)}
            Sugira 3 outros vinhos que combinem com esse prato. Varie uvas, estilos ou faixas de preço
            (por exemplo, uma opção mais em conta, uma clássica e uma diferente) para dar escolha real ao usuário,
            sempre dentro dos filtros acima, se houver.
            Os preços devem ser estimativas aproximadas do mercado brasileiro, nunca valores oficiais.

            Responda EXCLUSIVAMENTE um objeto JSON válido, sem texto introdutório nem blocos markdown, com esta estrutura:
            {
              "vinhos": [
                {
                  "vinho": "Nome do vinho com variedade e região",
                  "motivo": "Em uma ou duas frases, por que combina com o prato",
                  "preco_medio": "Preço médio no Brasil (ex: R$ 89,00)",
                  "categoria_tier": "Custo-Benefício, Seleção Especial ou Premium"
                }
              ]
            }
        `;
    }

    renderizarOutrosVinhos(vinhos) {
        const lista = document.getElementById("other-wines-list");
        lista.innerHTML = "";

        vinhos.forEach((item) => {
            const bloco = document.createElement("div");
            bloco.className = "wm-card wm-card-full";

            const conteudo = document.createElement("div");
            conteudo.className = "wm-card-content";

            const titulo = document.createElement("h4");
            titulo.className = "wf-prato-nome";
            titulo.textContent = item.vinho;

            const motivo = document.createElement("p");
            motivo.textContent = item.motivo || "";

            const meta = document.createElement("div");
            meta.className = "wm-others-meta";
            [item.categoria_tier, item.preco_medio].forEach((texto) => {
                if (!texto) return;
                const chip = document.createElement("span");
                chip.textContent = texto;
                meta.appendChild(chip);
            });

            const botao = document.createElement("button");
            botao.type = "button";
            botao.className = "wm-btn-secondary wf-btn-buscar";
            botao.textContent = "Escolher este vinho";
            botao.addEventListener("click", () => this.escolherOutroVinho(item.vinho, botao));

            conteudo.append(titulo, motivo, meta, botao);
            bloco.appendChild(conteudo);
            lista.appendChild(bloco);
        });
    }

    // Troca o vinho principal pelo escolhido, com detalhes completos (serviço, playlist, preços)
    async escolherOutroVinho(nomeVinho, botao) {
        const textoOriginal = botao.textContent;
        botao.disabled = true;
        botao.textContent = "Carregando...";

        try {
            const prompt = this.montarPromptVinho(this.pratoAtual, nomeVinho);
            const resultado = await this.chamarIA(prompt);
            resultado.vinho = resultado.vinho || nomeVinho;
            this.renderizarResultado(resultado, this.pratoAtual);
            document.getElementById("results-section").scrollIntoView({ behavior: "smooth" });
        } catch (error) {
            console.error("Erro ao trocar de vinho:", error);
            this.mostrarAviso(error.message);
            botao.disabled = false;
            botao.textContent = textoOriginal;
        }
    }

    // Partes do modal que são iguais nos dois modos: serviço, playlist e preços
    preencherModalComum(resultado, nomeVinho, temperaturaPadrao = "") {
        // Dicas de Serviço
        document.getElementById("modal-wine-temp").textContent = resultado.temperatura || temperaturaPadrao || "16°C a 18°C";
        document.getElementById("modal-wine-aeration").textContent = resultado.tempo_aeracao || "Não necessita aeração prévia";

        // Playlist Ideal
        if (resultado.playlist) {
            const playlistTitle = document.getElementById("modal-playlist-title");
            const playlistDesc = document.getElementById("modal-playlist-desc");
            const playlistLink = document.getElementById("modal-playlist-link");

            if (playlistTitle) playlistTitle.textContent = resultado.playlist.nome || "Playlist WineMatch";
            if (playlistDesc) playlistDesc.textContent = resultado.playlist.descricao || "Trilha sonora personalizada para sua refeição.";
            if (playlistLink) {
                const buscaCodificada = encodeURIComponent(resultado.playlist.nome || "Wine Dinner Jazz");
                playlistLink.href = `https://open.spotify.com/search/${buscaCodificada}`;
            }
        }

        // Hub de Comparação de Preços
        const pricesList = document.getElementById("modal-prices-list");
        if (pricesList) {
            pricesList.innerHTML = "";
            const lojas = Array.isArray(resultado.comparacao_lojas) ? resultado.comparacao_lojas : [];

            lojas.forEach((item) => {
                const row = document.createElement("div");
                row.className = "comparison-row";

                const badgeClass = item.tipo_badge === "badge-cheapest" ? "badge-cheapest" : "badge-freeship";
                const linkBusca = `https://www.google.com/search?q=${encodeURIComponent((nomeVinho || "") + " " + item.loja)}`;

                row.innerHTML = `
                    <div class="store-info">
                        <div class="store-logo-placeholder">${escapeHtml(item.inicial || String(item.loja).charAt(0))}</div>
                        <div>
                            <div class="store-name">${escapeHtml(item.loja)}</div>
                            <div class="store-badges"><span class="${badgeClass}">${escapeHtml(item.destaque || "Oferta online")}</span></div>
                        </div>
                    </div>
                    <div class="store-price-action">
                        <div class="store-price">${escapeHtml(item.preco)}</div>
                        <a href="${linkBusca}" target="_blank" rel="noopener noreferrer" class="btn-buy-mock">
                            Ver Oferta
                        </a>
                    </div>
                `;
                pricesList.appendChild(row);
            });
        }
    }

    mostrarAviso(mensagem) {
        let toast = document.getElementById("toast");
        if (!toast) {
            toast = document.createElement("div");
            toast.id = "toast";
            toast.setAttribute("role", "status");
            document.body.appendChild(toast);
        }
        toast.textContent = mensagem;
        toast.classList.add("show");
        clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => toast.classList.remove("show"), 3500);
    }

    copiarHarmonizacao() {
        const vinho = document.getElementById("res-vinho").textContent;
        const harmonizacao = document.getElementById("res-harmonizacao").textContent;
        const temperatura = document.getElementById("res-temperatura").textContent;

        const texto = `${vinho}\n\nPor que combina: ${harmonizacao}\nTemperatura: ${temperatura}\n\nSugestão do WineMatch`;

        navigator.clipboard.writeText(texto).then(() => {
            this.mostrarAviso("Recomendação copiada.");
        }).catch((err) => {
            console.error("Erro ao copiar:", err);
        });
    }
}

// Inicializa a aplicação após o carregamento completo do DOM
document.addEventListener("DOMContentLoaded", () => {
    const app = new WineMatchApp();
    app.init();
});
