# Plafond Viatura

PWA local-first para gerir um plafond mensal de viatura (combustível, portagens e estacionamento).

- O valor do plafond é definido pelo utilizador no primeiro arranque e guardado apenas nos seus dados — não existe no código.
- Dados locais em IndexedDB; funciona offline e pode ser instalada no ecrã principal.
- Sincronização manual com a pasta privada da aplicação no Google Drive (`drive.appdata`), com fusão registo a registo entre dispositivos.
- Sem rollover entre meses, sem sub-limites por categoria, alertas aos 50%, 80% e 100% do plafond.

## Configuração

1. Criar um projeto na Google Cloud Console e ativar a Google Drive API.
2. Criar um Client ID OAuth do tipo "Web application", autorizando a origem onde a PWA está alojada.
3. Colar o Client ID nas Definições > Sincronização da app (fica guardado só no aparelho, nunca no código).
4. Publicar os ficheiros estáticos (por exemplo, GitHub Pages).
