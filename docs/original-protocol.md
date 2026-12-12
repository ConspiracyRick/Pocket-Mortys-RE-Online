# Original Pocket Mortys multiplayer protocol

Generated from the v2.41.0 libil2cpp.so decompile (Ghidra) and il2cpp dump. Every call is an HTTPS POST of a JSON
body (LitJson-serialised anonymous object) to `https://{shard}.game.bps-pmnet.com<path>`, with header
`X-PMCLIENT: UnityApp(<platform>)`. Errors come back as `{"error": {"code": "<ENUM NAME>"}}`.

The RE Online Worker serves this protocol under `/pm`. Status: **done** = implemented in src/routes/pm.ts.

## Handshake

1. `/user/register` `{username, player_avatar_ids}` -> `{secret, player_id, username, player_avatar_id}`
2. `/user/login` `{secret, consent_identifier}` -> `{session_url}`
3. GET `session_url` as server-sent events; first event `session_start` -> `{session_id, ping_url, ping_interval, keep_alive, worlds}`
4. Everything else posts `session_id` in the body.

## Calls

| API | Method | Path | Body fields | Status |
|---|---|---|---|---|
| NetworkGeneralAPI | LoadMultiplayerGachaInfo | `/session/gacha-info` | session_id | |
| NetworkGeneralAPI | GetPendingResults | `/event/pending` | session_id | |
| NetworkGeneralAPI | ClaimEventRewards | `/event/claim` | session_id, event_id | |
| NetworkGeneralAPI | PurchaseMultiplayerGacha | `/session/gacha` | session_id, gacha_id | |
| NetworkGeneralAPI | ValidateIAPPurchase | `/iap` | secret, platform, sessionID, receipt, transaction_id | |
| NetworkGeneralAPI | UpdateDisplayedProducts | `/iap/display/list` |  | |
| NetworkPlayerAPI | GetDetails | `/session/player-details` | session_id, include | done |
| NetworkPlayerAPI | Connected | `/morty/slots/config` | session_id | |
| NetworkPlayerAPI | DeckSlotConfigs | `/decks/slots/config` | session_id | |
| NetworkPlayerAPI | MortySlotConfigs | `/morty/slots/config` | session_id | |
| NetworkPlayerAPI | Register | `/user/register` | username, player_avatar_ids | done |
| NetworkPlayerAPI | SetState | `/session/state` | session_id, state | done |
| NetworkPlayerAPI | PurchaseMortySlot | `/session/morty/slots/buy` | session_id | |
| NetworkPlayerAPI | CompleteMortySlotFTUE | `/session/morty/slots/ftue` | session_id | |
| NetworkPlayerAPI | PurchaseDeckSlot | `/session/decks/slots/buy` | session_id | |
| NetworkPlayerAPI | EditDeck | `/session/deck/edit` | session_id, deck_id, owned_morty_ids | |
| NetworkPlayerAPI | EditMortyAttacks | `/session/owned_morties/learn-attacks` | session_id, owned_morties, morty_labs | |
| NetworkPlayerAPI | LockMorty | `/session/owned_morties/lock` | session_id, owned_morty_id, is_locked | done |
| NetworkPlayerAPI | AttemptReleaseMortys | `/session/owned_morties/attempt-release-multiple` | session_id, owned_morty_ids | done |
| NetworkPlayerAPI | ReleaseMortys | `/session/owned_morties/release-multiple` | session_id, owned_morty_ids | done |
| NetworkPlayerAPI | SetActiveDeck | `/session/deck/set-active` | session_id, deck_id | |
| NetworkPlayerAPI | PurchaseDimension | `/session/dimensions/buy` | session_id, dimension_to_buy_id | |
| NetworkPlayerAPI | GetOwnedDimensions | `/session/dimensions/query` | session_id | |
| NetworkPlayerAPI | UseItemOnAccount | `/session/use-shiny-potion` | session_id | done |
| NetworkPlayerAPI | UseShinyPotion | `/session/use-shiny-potion` | session_id | done |
| NetworkPlayerAPI | HealActiveMortyDeck | `/session/heal` | session_id | done |
| NetworkPlayerAPI | UseItem | `/session/use-item` | session_id, owned_morty_id, item_id | done |
| NetworkPlayerAPI | UseGeneralItem | `/session/use-general-item` | session_id, item_id | |
| NetworkPlayerAPI | BuyItem | `/session/buy-item` | session_id, item_id | done |
| NetworkPlayerAPI | CraftRecipe | `/session/recipe/use` | session_id, recipe_id | |
| NetworkPlayerAPI | BuyAvatar | `/session/player-avatar/buy` | session_id, player_avatar_id | |
| NetworkPlayerAPI | UseAvatar | `/session/player-avatar/set-active` | session_id, player_avatar_id | |
| NetworkPlayerAPI | MigrateSPAvatars | `/session/player-avatar/migrate` | session_id, player_avatar_ids | |
| NetworkPlayerAPI | AbsorbMorties | `/session/owned_morties/absorb` | session_id, owned_morty_id, absorb_owned_morty_ids | |
| NetworkPlayerAPI | GetChallenges | `/session/challenge/list` | session_id | |
| NetworkPlayerAPI | ClaimChallenge | `/session/challenge/claim-reward` | session_id, challenge_id | |
| NetworkPlayerAPI | PassVideoReward | `/session/incentive/reject` | session_id, incentive_id | |
| NetworkPlayerAPI | CheckIfDimensionFTUERewardsDispensed | `/session/dimensions/check-if-dimension-ftue-rewards-dispensed` | session_id, dimension_id | |
| NetworkPlayerAPI | DispenseFTUERewards | `/session/dimensions/dispense-dimension-ftue-rewards` | session_id, dimension_id | |
| NetworkPlayerAPI | DispenseFtueItem | `/session/dispense-item` | session_id, item_id | |
| NetworkSessionAPI | Connect | `/user/login` | secret, consent_identifier | done |
| NetworkSessionAPI | ESStartHandler | `/session/player-details` | session_id, include | done |
| NetworkSessionAPI | EmoteToUser | `/session/emote/p2p` | session_id, player_id, emote | |
| NetworkSessionAPI | EmoteToRoom | `/session/emote/room` | session_id, emote | |
| NetworkSessionAPI | ReportProfanity | `/session/player-flag` | session_id, player_id | |
| NetworkArenaAPI | RequestListOfArenas | `/arena/events/list` | session_id | |
| NetworkArenaAPI | RequestLeaderboard | `/arena/scores/list` | session_id, event_id, should_add_bots | |
| NetworkArenaAPI | RequestEnergyLevels | `/arena/energy/fetch` | session_id, event_id | |
| NetworkArenaAPI | RequestPendingRewards | `/arena/rewards/pending/list` | session_id | |
| NetworkArenaAPI | RequestClaimRewards | `/arena/rewards/claim` | session_id, event_id | |
| NetworkArenaAPI | RequestRewardBrackets | `/arena/rewards/list` | session_id, event_id | |
| NetworkBattleAPI | SelectingMove | `/session/battle/ready` | session_id, battle_id | |
| NetworkBattleAPI | SelectMove | `/session/battle/move` | session_id, battle_id, type, owned_morty_id, move_id | |
| NetworkBattleAPI | BattleStartHandler | `/session/player-details` | session_id, include | done |
| NetworkBattleInviteAPI | SendInviteUser | `/session/battle-invite/create` | session_id, opponent_player_id, battle_type | |
| NetworkBattleInviteAPI | RespondToReceivedInvite | `/session/battle-invite/response` | session_id, token, accept | |
| NetworkBattleInviteAPI | SendInviteBot | `/session/battle-bot` | session_id, bot_id | |
| NetworkBattleInviteAPI | SendInviteWildMorty | `/session/battle-wild-morty` | wild_morty_id, session_id | |
| NetworkBattleInviteAPI | SendInviteCustomBattle | `/session/battle-custom-battle` | battle_config_id, session_id | |
| NetworkBattleInviteAPI | SendInviteRaidBoss | `/session/battle-boss` | raid_boss_id, session_id, currency | |
| NetworkBattleInviteAPI | SendInviteArenaBot | `/arena/battle/bot` | session_id, event_id, use_energy, is_tutorial | |
| NetworkBattleInviteAPI | CancelPendingSentInvite | `/session/battle-invite/revoke` | session_id, token | |
| NetworkFriendAPI | Connected | `/trading/config` | session_id | |
| NetworkFriendAPI | GetTradeConfig | `/trading/config` | session_id | |
| NetworkFriendAPI | RefreshData | `/session/friend/list` | session_id | |
| NetworkFriendAPI | SearchForUser | `/session/friend/search` | session_id, query | |
| NetworkFriendAPI | SendRequest | `/session/friend/request` | session_id, player_id | |
| NetworkFriendAPI | RespondToRequest | `/session/friend/response` | session_id, player_id, approve | |
| NetworkFriendAPI | Remove | `/session/friend/remove` | session_id, player_id | |
| NetworkFriendAPI | RequestMorty | `/session/friend/request-morty` | session_id, morty_id | |
| NetworkFriendAPI | DonateMorty | `/session/friend/donate-morty` | session_id, player_id, owned_morty_id | |
| NetworkFriendAPI | RequestMortyTrade | `/trading/request-morty` | session_id, player_id, owned_morty_id, requested_morty_id, request_variant, is_free_trade | |
| NetworkFriendAPI | SubmitMortyTradeOffer | `/trading/offer-morty` | session_id, player_id, offered_morty_id, trade_request_id | |
| NetworkFriendAPI | GetTradeData | `/trading/get-trades` | session_id, player_id | |
| NetworkFriendAPI | TradeOfferResponse | `/trading/offer-response` | trade_request_id, trade_offer_id, request_accepted | |
| NetworkFriendAPI | CancelTrade | `/trading/cancel-trade` | trade_id | |
| NetworkFriendAPI | CancelTradeOffer | `/trading/cancel-trade-offer` | trade_offer_id | |
| NetworkFriendAPI | DonationMortyReceivedHandler | `/session/friend/list` | session_id | |
| NetworkFriendAPI | TradRequestSummitedHandler | `/session/player-details` | session_id, include | done |
| NetworkFriendAPI | TradeOfferdSummitHandler | `/session/player-details` | session_id, include | done |
| NetworkFriendAPI | TradOfferAcceptdHandler | `/session/player-details` | session_id, include | done |
| NetworkFriendAPI | TradOfferRejectHandler | `/session/player-details` | session_id, include | done |
| NetworkFyreSaleAPI | RequestPurchaseItem | `/lte/fyre/purchase/item` | event_id, item_id, session_id | |
| NetworkFyreSaleAPI | RequestPurchasePack | `/lte/fyre/purchase/pack` | event_id, session_id | |
| NetworkFyreSaleAPI | RequestSummerBattle | `/lte/fyre/battle/summer` | event_id, session_id | |
| NetworkFyreSaleAPI | RequestListOfFyreSales | `/lte/fyre/events/list` | session_id | |
| NetworkMovingMortysAPI | RequestPurchasePass | `/moving-mortys/purchase-pass` | player_id, event_id, mode_id, session_id | |
| NetworkMovingMortysAPI | RequestBattle | `/moving-mortys/battle` | player_id, event_id, session_id | |
| NetworkMovingMortysAPI | RequestListOfEvents | `/moving-mortys/events/list` | player_id | |
| NetworkPromotionAPI | RequestLimtedTimePromotionsData | `/promos/active` |  | |
| NetworkRoomAPI | Disconnected | `/session/leave-room` | session_id | |
| NetworkRoomAPI | Leave | `/session/leave-room` | session_id | |
| NetworkRoomAPI | Join | `/session/join-room` | session_id, world_id | done |
| NetworkRoomAPI | RequestEventCheck | `/event/check` | session_id | |
| NetworkRoomAPI | Unpause | `/session/room-details` | session_id | |
| NetworkRoomAPI | RequestPickupCollect | `/session/collect-pickup` | session_id, pickup_id | |
| NetworkRoomAPI | RequestRewardBrackets | `/event/brackets` | session_id | |

97 calls.
