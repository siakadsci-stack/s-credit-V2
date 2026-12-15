/* S crédits : réglages de vente et de parrainage.
   Modifiez ce fichier, puis recompilez l'APK (ou remettez les fichiers en ligne). */
window.SCREDITS_CONFIG = {
  prix: 5000,        // prix de vente en FCFA (doit être identique à PRIX dans le script Google)
  commission: 1000,  // commission du parrain en FCFA (identique à COMMISSION dans le script Google)
  jours: 365,        // durée de la licence achetée : 365 = 1 an
  serveur: 'https://script.google.com/macros/s/AKfycbyvvcjEVAhXcJ1NG0wiUDnFnYBZAGyHUm9CYmv4K3-GuPigp1FTXegvF9xnnYGdkbtDeQ/exec',       // lien « Application Web » de votre script Google (voir GUIDE-VENTE.md)
  admin: false,      // false = pas d'espace administrateur dans l'application (activation uniquement par le tableau Google)
  contact: '2250707129074',       // votre numéro WhatsApp de vente avec l'indicatif, sans + ni espaces (ex. '2250700000000')
  maxAppareils: 2,                // nombre d'appareils autorisés par compte de sauvegarde en ligne

  // Sauvegarde en ligne et connexion sur plusieurs appareils (voir GUIDE-FIREBASE.md).
  // Laissez « null » pour une version sans sauvegarde en ligne. Pour l'activer, remplacez null par :
  //   { apiKey: 'AIza...', projectId: 'mon-projet' }
  firebase: { apiKey: 'AIzaSyC30n8vK-U28vNg1c8b9OxCIjrOVDt60c4', projectId: 'scredits-52eb0' }
};
