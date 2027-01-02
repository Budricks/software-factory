// TEST-NET-1. UDP-connect prüft die Route, ohne ein Paket zu verschicken.
// Nur ein fehlender Netzweg zählt, kein Timeout oder abgewiesener Port.
import { createSocket } from "node:dgram";
import { connect } from "node:net";
const address = "192.0.2.1";
const udp = createSocket("udp4");
udp.on("error", err => {
  udp.close();
  if (err.code !== "ENETUNREACH") throw err;
  const tcp = connect({host: address, port: 5432, timeout: 2000});
  tcp.on("connect", () => { throw Error("externe TCP-Verbindung möglich"); });
  tcp.on("timeout", () => { throw Error("kein Beleg für Netzsperre"); });
  tcp.on("error", err => {
    if (err.code !== "ENETUNREACH") throw err;
    console.log("PASS externe Adresse unerreichbar");
  });
});
udp.on("connect", () => { throw Error("externe Route vorhanden"); });
udp.connect(5432, address);
