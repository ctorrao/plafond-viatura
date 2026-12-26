// Configuração pública da aplicação.
// O Client ID OAuth NÃO vai no código: cada pessoa cola o seu nas
// Definições > Sincronização, e fica guardado só no aparelho
// (localStorage). Assim, quem fizer fork usa a sua própria OAuth app.
// Para criar um: Google Cloud Console > APIs & Services > Credentials >
// OAuth client ID (Web application), com a origem onde a PWA está
// alojada nas "Authorized JavaScript origins" e a Drive API ativa.
window.APP_CONFIG = {
  googleClientId: "",
  driveFileName: "plafond-viatura.json"
};
