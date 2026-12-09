// Fake SUMIT: the two endpoints the worker calls, on a local port.
import http from 'node:http';

const envelope = (Data, error = null) => ({
  Status: error ? 1 : 0,
  UserErrorMessage: error,
  TechnicalErrorDetails: null,
  Data,
});

export async function startFakeSumit({ companyId, apiKey }) {
  const requests = []; // every request: { path, headers, body }
  const payments = new Map(); // payment id -> Payment
  let nextPaymentId = 700001;
  let beginError = null;
  let getDown = false;
  let getDelay = 0;

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ path: req.url, headers: req.headers, body });
      const c = body.Credentials;
      let answer;
      if (req.method !== 'POST' || c?.CompanyID !== companyId || c?.APIKey !== apiKey) {
        answer = envelope(null, 'Invalid credentials');
      } else if (req.url === '/billing/payments/beginredirect/') {
        answer = beginError
          ? envelope(null, beginError)
          : envelope({ RedirectURL: `https://pay.sumit.example/hosted/${body.ExternalIdentifier}` });
        beginError = null;
      } else if (req.url === '/billing/payments/get/' && getDown) {
        answer = { Status: 2, UserErrorMessage: null, TechnicalErrorDetails: 'Service unavailable', Data: null };
      } else if (req.url === '/billing/payments/get/') {
        const payment = payments.get(body.PaymentID);
        answer = payment ? envelope({ Payment: payment }) : envelope(null, 'Payment not found');
      } else {
        answer = envelope(null, 'Unknown endpoint');
      }
      const send = () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
      if (req.url === '/billing/payments/get/' && getDelay) setTimeout(send, getDelay);
      else send();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    // Registers a payment as SUMIT would report it; returns its id.
    // A field given as undefined is left out of SUMIT's answer.
    addPayment(fields) {
      const ID = nextPaymentId++;
      const payment = { ID, CustomerID: 550001, ValidPayment: true, Amount: 9.99, Currency: 0, DocumentID: 880001, ...fields };
      payment.Status = payment.ValidPayment ? 0 : 1;
      payment.StatusDescription = payment.ValidPayment ? 'Success' : 'Declined';
      payments.set(ID, payment);
      return ID;
    },
    // The next beginredirect answers with this error.
    failNextBegin(message) {
      beginError = message;
    },
    // While down, payments/get answers a technical error for every payment.
    setGetDown(down) {
      getDown = down;
    },
    // payments/get answers after this many milliseconds.
    setGetDelay(ms) {
      getDelay = ms;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
