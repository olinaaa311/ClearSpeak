"use strict";
/* ClearSpeak Skill 5: browser handles the interface, Supabase holds content and private records. */
const $ = id => document.getElementById(id);
const config = window.CLEARSPEAK_CONFIG || {};
const readyConfig = /^https:\/\/.+\.supabase\.co\/?$/.test(config.supabaseUrl || "") &&
  !String(config.supabasePublishableKey || "").startsWith("PASTE_");
const db = readyConfig && window.supabase?.createClient ? window.supabase.createClient(
  config.supabaseUrl, config.supabasePublishableKey, {auth: {persistSession:true, autoRefreshToken:true}}
) : null;
let user = null;
let words = [], wordList = [], index = 0, mode = "lesson";
let lessons = [], lessonAt = 0, practiceMode = "word";
let lessonPracticed = new Set(), completedLessons = new Set();
let savedIds = new Set(), totalAttempts = 0, closeAttempts = 0;
let historyPage = 0, historyDone = false, latestRows = [];
const PAGE_SIZE = 10;
let recorder = null, stream = null, recordingURL = null, recordedFor = null, playbackAudio = null;
let recognizer = null, recognizedText = null, recognizerFailure = "", attemptVersion = 0;
let recognitionRun = 0, recognitionBusy = false, lastSavedRecognitionRun = -1;
let savingRecognitionRun = -1, manuallyReviewed = false;
let asrPipelinePromise = null;
let recordingBlob = null, recordingStats = null, selectedMicDeviceId = "", micSelectionWasManual = false;
let micAudioContext = null, micAnalyser = null, micMeterFrame = 0, micPeakLevel = 0;

function showCloud(message, isError=false) {
  $("cloudStatus").textContent=message;
  $("cloudStatus").dataset.error=String(isError);
}
function notify(msg,kind="") { const el=$("recordStatus"); el.textContent=msg; el.className="notice "+kind; }
function errorMessage(e) {return e?.message || "Unknown error";}
function normalize(s){return String(s||"").toLowerCase().replace(/[^a-z\s]/g,"").trim().replace(/\s+/g," ");}
function current(){return wordList[index] || null;}
function hintParts(item){
  const hint=String(item?.hint||"");
  const lesson=hint.match(/Lesson\s+(\d+)\s*:\s*([^|]+)/i);
  const say=hint.match(/Say:\s*([^|]+)/i);
  const example=hint.match(/Example:\s*(.+)$/i);
  return {num:lesson?Number(lesson[1]):null,title:lesson?lesson[2].trim():"Practice words",say:say?say[1].trim():hint,example:example?example[1].trim():""};
}
function targetText(){return practiceMode==="sentence"?(hintParts(current()).example||current()?.word||""):(current()?.word||"");}
function recordingKey(){return current()?current().id+"|"+practiceMode:null;}
function recordingForCurrent(){return !!recordingURL&&recordedFor===recordingKey();}
function buildLessons(){
  lessons=[];
  const groups=new Map();
  words.forEach((w,i)=>{const p=hintParts(w);const no=p.num||Math.floor(i/5)+1;
    if(!groups.has(no))groups.set(no,{number:no,title:p.num?p.title:`Lesson ${no}`,words:[]});
    groups.get(no).words.push(w);
  });
  lessons=[...groups.values()].sort((a,b)=>a.number-b.number);
  loadLessonCompletions();renderLessonChoices();
}
function completionKey(){return "clearspeak-completed-v2:"+(user?.id||"guest");}
function loadLessonCompletions(){
  try{const a=JSON.parse(localStorage.getItem(completionKey())||"[]");completedLessons=new Set(Array.isArray(a)?a:[]);}catch{completedLessons=new Set();}
}
function saveLessonCompletion(no){
  completedLessons.add(no);
  try{localStorage.setItem(completionKey(),JSON.stringify([...completedLessons]));}catch{}
  renderLessonChoices();
}
function renderLessonChoices(){
  const root=$("lessonChooser");if(!root)return;root.replaceChildren();
  if(!lessons.length){root.textContent="Lessons will appear when the practice words load.";return;}
  for(let i=0;i<lessons.length;i++){
    const item=lessons[i],completed=completedLessons.has(item.number);
    const b=document.createElement("button");b.type="button";b.className="lesson-card"+(completed?" completed":"");
    const no=document.createElement("span");no.className="lesson-number";no.textContent=`LESSON ${item.number}`;
    const title=document.createElement("span");title.className="lesson-title";title.textContent=item.title;
    const detail=document.createElement("span");detail.className="lesson-detail";detail.textContent=`${item.words.length} words · ${completed?"✓ Done on this device · Practise again":"Start whenever you like"}`;
    b.append(no,title,detail);b.onclick=()=>startLesson(i);root.append(b);
  }
}
function startLesson(i){
  if(!lessons[i])return;
  lessonAt=i;mode="lesson";wordList=lessons[i].words.slice();index=0;
  practiceMode="word";lessonPracticed=new Set();displayWord();navigate("practice");
}
function startQuickLesson(){
  const i=lessons.findIndex(x=>!completedLessons.has(x.number));
  startLesson(i<0?0:i);
}
function updateLessonStatus(){
  const el=$("lessonStatus"),finish=$("finishLesson");
  if(!el)return;
  const show=mode==="lesson",done=lessonPracticed.size;
  el.textContent=show?`${done} of ${wordList.length} words practised in this lesson`:`Saved-word practice`;
  finish.classList.toggle("hide",!show||done!==wordList.length||!wordList.length);
}
function completeLesson(){
  if(mode!=="lesson"||!wordList.length||lessonPracticed.size!==wordList.length){
    return notify(`Record all ${wordList.length} words at least once to complete this lesson.`,"warn");
  }
  saveLessonCompletion(lessons[lessonAt].number);
  $("completeText").textContent=`You recorded all ${wordList.length} words from Lesson ${lessons[lessonAt].number}: ${lessons[lessonAt].title}. You can stop for today or continue with the next lesson.`;
  $("continueLesson").textContent=lessonAt<lessons.length-1?"Continue to the next lesson →":"Practise Lesson 1 again →";
  navigate("complete");
}
function setPracticeMode(next){
  if(next==="sentence"&&!hintParts(current()).example)return notify("This word doesn't have an example sentence yet.","warn");
  if(recorder?.state==="recording")return notify("Stop recording before changing practice modes.","warn");
  if(next===practiceMode)return;
  practiceMode=next;discardAudio();updatePracticeMode();
  notify(`Ready to practise the ${practiceMode}.`);
}
function updatePracticeMode(){
  const sentence=hintParts(current()).example;
  $("exampleSentence").textContent=sentence?`“${sentence}”`:"No example sentence for this word yet.";
  $("sentenceMode").disabled=!sentence;
  $("wordMode").className="btn "+(practiceMode==="word"?"blue":"outline");
  $("sentenceMode").className="btn "+(practiceMode==="sentence"?"blue":"outline");
  $("practiceTargetLabel").textContent=practiceMode==="word"?"You are practising one word.":"You are practising the complete example sentence.";
  $("activeTargetType").textContent=practiceMode==="word"?"the word":"the sentence";
  $("checkWord").textContent=practiceMode==="word"?"🔍 Check my word":"🔍 Check my sentence";
  $("recognitionFeedback").textContent=`Record the ${practiceMode} for automatic recognition feedback, or use Check my ${practiceMode} to try again.`;
}

function navigate(page){
  if(recorder?.state==="recording"){notify("Stop your recording before changing pages.","warn");return;}
  document.querySelectorAll(".page").forEach(el=>el.classList.toggle("active",el.id===page));
  document.querySelectorAll("nav button").forEach(el=>{
    const yes=el.dataset.page===page; el.classList.toggle("active",yes);
    if(yes) el.setAttribute("aria-current","page");else el.removeAttribute("aria-current");
  });
  if(page!=="practice"&&recognitionBusy)stopRecognition();
  if(page==="progress") refreshProgress();
  window.scrollTo({top:0,behavior:"auto"});
}
function enableControls(){
  const hasWords=!!words.length;
  $("startPractice").disabled=!hasWords;
  $("playModel").disabled=!hasWords;
  $("record").disabled=!hasWords;
  $("prevWord").disabled=!hasWords;
  $("nextWord").disabled=!hasWords;
  $("saveWeak").disabled=!hasWords||!user;
  $("practiceSaved").disabled=!savedIds.size||!user;
  $("downloadReport").disabled=!user;
  $("clearProgress").disabled=!user;
  const canCheck = hasWords && recordingForCurrent() && !recognitionBusy && recorder?.state!=="recording";
  $("checkWord").disabled=!canCheck;
  const canManual = canCheck && !!user && recognizedText===null && !manuallyReviewed;
  $("markGood").disabled=!canManual;
  $("markWeak").disabled=!canManual;
}
function stopRecognition(){
  recognitionRun++;
  try {recognizer?.abort();} catch {}
  recognizer=null;
  recognitionBusy=false;
}
function isVirtualMicrophoneLabel(label){
  return /(virtual|teams audio device|blackhole|soundflower|loopback|vb-audio)/i.test(label||"");
}
function isBuiltInMicrophoneLabel(label){
  return /(mac\s*input\s*mic|macbook|built[ -]?in|internal|laptop.*microphone|microphone.*array|array.*microphone)/i.test(label||"");
}
async function refreshMicrophoneChoices(preferredId=""){
  const select=$("micInput");
  if(!select||!navigator.mediaDevices?.enumerateDevices)return;
  try{
    const devices=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==="audioinput");
    const currentId=preferredId||selectedMicDeviceId||select.value;
    const currentDevice=devices.find(d=>d.deviceId===currentId);
    const builtInDevice=devices.find(d=>!isVirtualMicrophoneLabel(d.label)&&isBuiltInMicrophoneLabel(d.label));
    const firstPhysicalDevice=devices.find(d=>Boolean(d.label)&&!isVirtualMicrophoneLabel(d.label));
    let wanted="";
    if(micSelectionWasManual){
      wanted=currentDevice?.deviceId||"";
    }else if(builtInDevice){
      wanted=builtInDevice.deviceId;
    }else if(currentDevice&&!isVirtualMicrophoneLabel(currentDevice.label)){
      wanted=currentDevice.deviceId;
    }else if(firstPhysicalDevice){
      wanted=firstPhysicalDevice.deviceId;
    }
    devices.sort((a,b)=>Number(isVirtualMicrophoneLabel(a.label))-Number(isVirtualMicrophoneLabel(b.label)));
    select.replaceChildren();
    const fallback=document.createElement("option");
    fallback.value="";
    fallback.textContent="System default microphone";
    select.append(fallback);
    devices.forEach((device,i)=>{
      const option=document.createElement("option");
      option.value=device.deviceId;
      const label=device.label||("Microphone "+(i+1)+" (grant permission first)");
      option.textContent=isVirtualMicrophoneLabel(label)?(label+" — virtual input"):label;
      select.append(option);
    });
    select.value=wanted;
    selectedMicDeviceId=select.value;
    const activeDevice=devices.find(d=>d.deviceId===selectedMicDeviceId);
    const status=$("micLevelText");
    if(status&&activeDevice&&isBuiltInMicrophoneLabel(activeDevice.label)){
      status.textContent="Using your computer's built-in microphone.";
    }else if(status&&activeDevice&&isVirtualMicrophoneLabel(activeDevice.label)){
      status.textContent="Virtual microphone selected. Choose your computer's built-in microphone instead.";
    }else if(status&&devices.length&&devices.every(d=>isVirtualMicrophoneLabel(d.label))){
      status.textContent="No physical microphone found. Check your computer's Sound > Input settings.";
    }
  }catch{
    const status=$("micLevelText");
    if(status)status.textContent="Could not list microphones";
  }
}
async function acquireMicrophone(){
  const audio={
    channelCount:{ideal:1},
    echoCancellation:true,
    noiseSuppression:true,
    autoGainControl:true
  };
  if(selectedMicDeviceId){
    try{
      return await navigator.mediaDevices.getUserMedia({
        audio:{...audio,deviceId:{exact:selectedMicDeviceId}}
      });
    }catch(error){
      if(error?.name!=="OverconstrainedError"&&error?.name!=="NotFoundError")throw error;
      notify("That microphone is unavailable. Trying the system default…","warn");
    }
  }
  const defaultStream=await navigator.mediaDevices.getUserMedia({audio});
  if(!micSelectionWasManual){
    try{
      const devices=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==="audioinput");
      const builtInDevice=devices.find(d=>!isVirtualMicrophoneLabel(d.label)&&isBuiltInMicrophoneLabel(d.label));
      const activeId=defaultStream.getAudioTracks()[0]?.getSettings?.().deviceId||"";
      if(builtInDevice?.deviceId&&builtInDevice.deviceId!==activeId){
        try{
          const builtInStream=await navigator.mediaDevices.getUserMedia({
            audio:{...audio,deviceId:{exact:builtInDevice.deviceId}}
          });
          defaultStream.getTracks().forEach(track=>track.stop());
          selectedMicDeviceId=builtInDevice.deviceId;
          const select=$("micInput");
          if(select)select.value=builtInDevice.deviceId;
          return builtInStream;
        }catch{
          // Keep the working system-default stream if the built-in input cannot be opened.
        }
      }
    }catch{
      // Device labels may remain hidden until permission is granted; use the system default.
    }
  }
  return defaultStream;
}
async function measureRecordingLevel(blob){
  const Ctx=window.AudioContext||window.webkitAudioContext;
  if(!Ctx||!blob)return null;
  const ctx=new Ctx();
  try{
    const buffer=await ctx.decodeAudioData(await blob.arrayBuffer());
    let peak=0,sum=0,count=0;
    for(let channel=0;channel<buffer.numberOfChannels;channel++){
      const data=buffer.getChannelData(channel);
      for(let i=0;i<data.length;i++){
        const value=Math.abs(data[i]);
        if(value>peak)peak=value;
        sum+=data[i]*data[i];count++;
      }
    }
    const rms=count?Math.sqrt(sum/count):0;
    return {peak,rms,duration:buffer.duration,level:Math.min(100,Math.round(peak*100))};
  }finally{ctx.close().catch(()=>{});}
}
function stopMicMeter(){
  if(micMeterFrame)cancelAnimationFrame(micMeterFrame);
  micMeterFrame=0;
  try{micAnalyser?.disconnect();}catch{}
  micAnalyser=null;
  if(micAudioContext){const ctx=micAudioContext;micAudioContext=null;ctx.close().catch(()=>{});}
  const fill=$("micLevelFill"), label=$("micLevelText");
  if(fill)fill.style.width="0%";
  if(label)label.textContent="Microphone ready";
}
async function startMicMeter(mediaStream){
  stopMicMeter();micPeakLevel=0;
  const track=mediaStream.getAudioTracks()[0];
  const deviceName=track?.label||"Selected microphone";
  const status=$("micLevelText");
  if(status)status.textContent=`Using ${deviceName} · speak now`;
  if(track){
    track.onmute=()=>{if(status)status.textContent="Microphone input muted by the browser";};
    track.onunmute=()=>{if(status)status.textContent=`Using ${deviceName} · speak now`;};
    track.onended=()=>{if(status)status.textContent="Microphone disconnected";};
  }
  const Ctx=window.AudioContext||window.webkitAudioContext;
  if(!Ctx)return;
  try{
    micAudioContext=new Ctx();
    await micAudioContext.resume();
    const source=micAudioContext.createMediaStreamSource(mediaStream);
    micAnalyser=micAudioContext.createAnalyser();
    micAnalyser.fftSize=1024;
    source.connect(micAnalyser);
    const samples=new Float32Array(micAnalyser.fftSize);
    const tick=()=>{
      if(!micAnalyser)return;
      micAnalyser.getFloatTimeDomainData(samples);
      let sum=0;
      for(let i=0;i<samples.length;i++)sum+=samples[i]*samples[i];
      const rms=Math.sqrt(sum/samples.length);
      const level=Math.min(100,Math.round(rms*700));
      micPeakLevel=Math.max(micPeakLevel,level);
      const fill=$("micLevelFill"),label=$("micLevelText");
      if(fill)fill.style.width=level+"%";
      if(label)label.textContent=level<2
        ?`Using ${deviceName} · no sound detected yet`
        :`Using ${deviceName} · sound detected ${level}%`;
      micMeterFrame=requestAnimationFrame(tick);
    };
    tick();
  }catch{
    stopMicMeter();
    if(status)status.textContent="Live meter unavailable";
  }
}
function discardAudio(){
  stopRecognition();stopMicMeter();recordingBlob=null;recordingStats=null;
  if(playbackAudio){playbackAudio.pause();playbackAudio.removeAttribute("src");playbackAudio.load();playbackAudio.hidden=true;}
  if(recordingURL){URL.revokeObjectURL(recordingURL);recordingURL=null;}
  recordedFor=null;recognizedText=null;recognizerFailure="";
  lastSavedRecognitionRun=-1;savingRecognitionRun=-1;manuallyReviewed=false;
  $("replay").disabled=true;
  $("recognitionFeedback").className="notice";
  $("recognitionFeedback").textContent=`Record the ${practiceMode} for an automatic recognition check.`;
  enableControls();
}
function displayWord(){
  if(!current()) {
    $("practiceWord").textContent="No published practice words yet";
    $("wordHint").textContent="Set up Supabase, then run the SQL file to add words.";
    $("wordCount").textContent="Word 0 of 0";
    $("wordProgressFill").style.width="0%";
    $("wordProgress").setAttribute("aria-valuenow","0");
    $("exampleSentence").textContent="";$("wordHint").textContent="";
    enableControls();return;
  }
  discardAudio();
  $("practiceWord").textContent=current().word;
  $("wordHint").textContent=hintParts(current()).say || "";
  updatePracticeMode();
  $("wordCount").textContent=`Word ${index+1} of ${wordList.length}`;
  $("setLabel").textContent=mode==="saved"?"Saved words":`Lesson ${lessons[lessonAt]?.number||1} · ${lessons[lessonAt]?.title||"Practice"}`;
  const pct=Math.round((index+1)*100/wordList.length);
  $("wordProgressFill").style.width=pct+"%";
  $("wordProgress").setAttribute("aria-valuenow",pct);
  updateLessonStatus();notify("Ready to practise.");enableControls();
}
async function loadWords(){
  if(!db){showCloud("Cloud setup needed: enter the Supabase URL and public key in config.js, then run the SQL schema.",true);displayWord();return;}
  const {data,error}=await db.from("practice_words").select("id,word,hint,model_audio_url,sort_order").eq("is_published",true).order("sort_order").order("id").limit(100);
  if(error){showCloud("Could not load lessons: "+errorMessage(error),true);return;}
  words=data || [];buildLessons();mode="lesson";lessonAt=0;wordList=lessons[0]?.words.slice()||[];index=0;displayWord();
  if(!words.length)showCloud("Connected, but no published words were found. Run the SQL seed in Supabase.",true);
  else showCloud(user?`Signed in · ${words.length} published words ready`:`${words.length} published words loaded · Sign in to save progress`);
}
async function signIn(){
  if(!db)return showCloud("Configure Supabase first.",true);
  const email=$("email").value.trim(), password=$("password").value;
  if(!email||!password)return showCloud("Enter an email and password.",true);
  const {error}=await db.auth.signInWithPassword({email,password});
  if(error) showCloud("Sign in failed: "+errorMessage(error),true);
}
async function signUp(){
  if(!db)return showCloud("Configure Supabase first.",true);
  const email=$("email").value.trim(),password=$("password").value;
  if(!email||password.length<6)return showCloud("Enter an email and a password with at least 6 characters.",true);
  const {data,error}=await db.auth.signUp({email,password});
  if(error)showCloud("Sign up failed: "+errorMessage(error),true);
  else if(!data.session) showCloud("Check your email for confirmation, then sign in. Use a test account, not personal classmate data.");
  else showCloud("Account created. Your progress can now be saved.");
}
async function signOut(){if(!db)return;const {error}=await db.auth.signOut();if(error)showCloud(errorMessage(error),true);}
async function onSession(session){
  const prior=user?.id;
  user=session?.user||null;
  $("guestControls").classList.toggle("hide",!!user);
  $("memberControls").classList.toggle("hide",!user);
  $("userLabel").textContent=user?`Signed in: ${user.email||"account"}`:"";
  if(prior!==user?.id){ savedIds=new Set(); totalAttempts=0;closeAttempts=0;latestRows=[];historyPage=0;historyDone=false;loadLessonCompletions();renderLessonChoices();}
  enableControls();
  if(user){
    await refreshProgress();
    if($("cloudStatus").dataset.error!=="true")showCloud(`Signed in · ${words.length} published words ready · Results save to Progress`);
  }else {renderProgress();showCloud(words.length?"Published practice words are ready. Sign in to save private progress.":"Sign in to save private progress once lessons load.");}
}
async function loadSavedWords(){
  savedIds=new Set();if(!user)return;
  const {data,error}=await db.from("saved_words").select("word_id").eq("user_id",user.id).order("created_at",{ascending:false}).limit(500);
  if(error)throw error;
  savedIds=new Set((data||[]).map(r=>r.word_id));
}
async function loadAttemptCounts(){
  totalAttempts=0;closeAttempts=0;if(!user)return;
  const [all,close]=await Promise.all([
    db.from("practice_attempts").select("id",{count:"exact",head:true}).eq("user_id",user.id),
    db.from("practice_attempts").select("id",{count:"exact",head:true}).eq("user_id",user.id).eq("review","close")
  ]);
  if(all.error||close.error)throw(all.error||close.error);
  totalAttempts=all.count||0;closeAttempts=close.count||0;
}
async function loadHistory(reset=false){
  if(reset){historyPage=0;historyDone=false;latestRows=[];}
  if(!user||historyDone)return;
  const start=historyPage*PAGE_SIZE;
  const {data,error}=await db.from("practice_attempts")
    .select("id,word_id,review,recognized_text,created_at,practice_words(word)")
    .eq("user_id",user.id).order("created_at",{ascending:false}).range(start,start+PAGE_SIZE-1);
  if(error)throw error;
  latestRows.push(...(data||[]));
  historyDone=(data||[]).length<PAGE_SIZE;
  historyPage++;
}
async function refreshProgress(){
  if(!user){renderProgress();return;}
  try{await Promise.all([loadSavedWords(),loadAttemptCounts()]);await loadHistory(true);renderProgress();enableControls();}
  catch(e){showCloud("Progress could not load: "+errorMessage(e),true);}
}
function renderProgress(){
  $("totalAttempts").textContent=user?totalAttempts:"0";
  $("closeAttempts").textContent=user?closeAttempts:"0";
  $("weakWordsCount").textContent=user?savedIds.size:"0";
  const root=$("savedWords");root.replaceChildren();
  if(!user){root.textContent="Sign in to see your saved words.";}
  else if(!savedIds.size){root.textContent="No words saved yet. Save a word from the Practice screen.";}
  else{
    const list=document.createElement("ul");list.className="wordlist";
    for(const id of savedIds){
      const row=words.find(w=>w.id===id);
      const li=document.createElement("li");const b=document.createElement("b");b.textContent=row?.word||`Archived word (${id.slice(0,8)})`;
      const remove=document.createElement("button");remove.className="btn outline small";remove.textContent="Remove";
      remove.onclick=()=>removeSaved(id);li.append(b,remove);list.append(li);
    }root.append(list);
  }
  const hist=$("attemptHistory");hist.replaceChildren();
  if(!user || !latestRows.length){const li=document.createElement("li");li.textContent=user?"No reviewed attempts yet.":"Sign in to see your practice history.";hist.append(li);}
  else for(const a of latestRows){
    const li=document.createElement("li"), left=document.createElement("div"), b=document.createElement("b"),sm=document.createElement("small"),tag=document.createElement("span");
    b.textContent=a.practice_words?.word||`Word ${a.word_id.slice(0,8)}`;
    const sentenceResult=String(a.recognized_text||"").startsWith("sentence:");
    const transcript=sentenceResult?String(a.recognized_text).slice(9):a.recognized_text;
    sm.textContent=new Date(a.created_at).toLocaleString()+(transcript&&transcript!=="manual"?` · browser heard “${transcript}”`:"");
    tag.className="tag "+(a.review==="close"?"good":"");
    tag.textContent=sentenceResult?(transcript==="manual"?(a.review==="close"?"Sentence self-reviewed":"Sentence: practise"):(a.review==="close"?"Sentence recognized":"Sentence: retry")):(a.recognized_text?(a.review==="close"?"Word recognized":"Try again"):(a.review==="close"?"Self-reviewed close":"Self-reviewed: practise"));
    left.append(b,sm);li.append(left,tag);hist.append(li);
  }
  $("olderAttempts").disabled=!user||historyDone;
  $("historyStatus").textContent=user?`${latestRows.length} shown · ${totalAttempts} total`:"Account required";
  enableControls();
}
async function saveWeak(){
  if(!user)return showCloud("Please sign in before saving difficult words.",true);
  if(!current())return;
  const id=current().id;
  const {error}=await db.from("saved_words").upsert({user_id:user.id,word_id:id},{onConflict:"user_id,word_id",ignoreDuplicates:true});
  if(error)notify("Could not save word: "+errorMessage(error),"warn");
  else {savedIds.add(id);enableControls();notify(`“${current().word}” was saved to your account.`,"ok");}
}
async function removeSaved(wordId){
  if(!user)return;
  const {error}=await db.from("saved_words").delete().eq("user_id",user.id).eq("word_id",wordId);
  if(error)showCloud("Could not remove word: "+errorMessage(error),true);
  else {savedIds.delete(wordId);renderProgress();}
}
async function review(kind){
  if(!user)return showCloud("Please sign in before saving a practice result.",true);
  if(!recordingForCurrent())return notify(`Record this ${practiceMode} before saving a review.`,"warn");
  if(recognizedText!==null)return notify("The browser already checked this word. You can try another recording.","warn");
  if(manuallyReviewed)return;
  const payload={user_id:user.id,word_id:current().id,review:kind,recognized_text:practiceMode==="sentence"?"sentence:manual":null};
  const {error}=await db.from("practice_attempts").insert(payload);
  if(error)return notify("Could not save review: "+errorMessage(error),"warn");
  if(kind==="practice")await saveWeak();
  manuallyReviewed=true;enableControls();
  notify(kind==="close"?"Manual review saved. You can retry or move on.":"Manual review saved. This word is in your saved list.","ok");
  totalAttempts++;if(kind==="close")closeAttempts++;
}
function preferredEnglishVoice(){
  const voices=speechSynthesis.getVoices();
  const english=voices.filter(v=>/^en([_-]|$)/i.test(v.lang||""));
  // Prefer familiar, natural-sounding English system voices when available.
  const preferredNames=[
    /Ava/i,
    /Samantha/i,
    /Allison/i,
    /Jenny/i,
    /Aria/i,
    /Microsoft.*Natural/i,
    /Google US English/i,
    /Alex/i,
    /Susan/i
  ];
  for(const pattern of preferredNames){
    const match=english.find(v=>pattern.test(v.name||""));
    if(match)return match;
  }
  return english.find(v=>/^en-US\b/i.test(v.lang||"")&&v.localService)
    ||english.find(v=>/^en-US\b/i.test(v.lang||""))
    ||english.find(v=>v.localService)
    ||english[0]
    ||null;
}
function playModel(){
  if(!current())return;
  if(!("speechSynthesis" in window)){
    if(current().model_audio_url){
      const audio=new Audio(current().model_audio_url);
      audio.play().catch(()=>notify("Model audio could not play.","warn"));
      return;
    }
    return notify("This browser cannot play a model voice.","warn");
  }
  const speak=()=>{
    speechSynthesis.cancel();
    const u=new SpeechSynthesisUtterance(targetText());
    const voice=preferredEnglishVoice();
    if(voice){u.voice=voice;u.lang=voice.lang;}
    else u.lang="en-US";
    u.rate=1;
    u.pitch=1;
    u.volume=1;
    u.onerror=()=>notify("The English model voice could not play. Check your browser's speech settings.","warn");
    speechSynthesis.speak(u);
  };
  if(speechSynthesis.getVoices().length){speak();return;}
  let started=false;
  const speakOnce=()=>{
    if(started)return;
    started=true;
    speechSynthesis.onvoiceschanged=null;
    speak();
  };
  speechSynthesis.onvoiceschanged=speakOnce;
  window.setTimeout(speakOnce,1000);
}
function isRecognitionMatch(transcript,target){
  // Compares the browser's transcript with the word or complete sentence.
  // This does not measure individual sounds or pronunciation accuracy.
  return normalize(transcript)!=="" && normalize(transcript)===normalize(target);
}
function sentenceWordCount(transcript,target){
  const actual=normalize(transcript).split(" ").filter(Boolean),expected=normalize(target).split(" ").filter(Boolean);
  // Ordered longest common subsequence: not a pronunciation score.
  const dp=Array(actual.length+1).fill(null).map(()=>Array(expected.length+1).fill(0));
  for(let i=1;i<=actual.length;i++)for(let j=1;j<=expected.length;j++){
    dp[i][j]=actual[i-1]===expected[j-1]?dp[i-1][j-1]+1:Math.max(dp[i-1][j],dp[i][j-1]);
  }
  return {matched:dp[actual.length][expected.length],total:expected.length};
}
function showTranscript(){
  const el=$("recognitionFeedback");
  if(recognizedText!==null){
    const match=isRecognitionMatch(recognizedText,targetText());
    const item=practiceMode==="word"?"word":"sentence";
    const detail=practiceMode==="sentence"&&!match?sentenceWordCount(recognizedText,targetText()):null;
    el.className="notice "+(match?"ok":"warn");
    el.textContent=`ClearSpeak heard: “${recognizedText}”\n${match?`✓ ${item==="word"?"Word":"Sentence"} recognized! It matches the target.`:`↻ Try again. ${detail?`The model matched ${detail.matched} of ${detail.total} words in order.`:"The recognized word did not match."}`}\nThis checks the words recognised in your recording; it is not a detailed accent or pronunciation score.${user?"\nResults are saved automatically when possible.":"\nSign in to save results to Progress."}`;
  }else if(recognitionBusy){
    el.className="notice";
    el.textContent="Analysing your saved recording… You do not need to speak again.";
  }else{
    el.className="notice";
    el.textContent=recognizerFailure||"Record the word, press Stop, then select Check my word to analyse that same recording.";
  }
}
async function saveRecognizedAttempt(run){
  if(!db||!user||!recordingForCurrent()||recognizedText===null||manuallyReviewed)return;
  if(run!==recognitionRun||run===lastSavedRecognitionRun||run===savingRecognitionRun)return;
  const wordId=current().id, transcript=recognizedText, type=practiceMode;
  const isMatch=isRecognitionMatch(transcript,targetText());
  savingRecognitionRun=run;
  try{
    const {error}=await db.from("practice_attempts").insert({
      user_id:user.id, word_id:wordId, review:isMatch?"close":"practice", recognized_text:(type==="sentence"?"sentence:":"").concat(transcript).slice(0,250)
    });
    if(error)throw error;
    lastSavedRecognitionRun=run;
    totalAttempts++;if(isMatch)closeAttempts++;
    if(run===recognitionRun)notify(isMatch?"✓ Recognized match saved to Progress.":"Recognition result saved. You can try the word again.",isMatch?"ok":"warn");
  }catch(e){if(run===recognitionRun)notify("Recognition worked, but the result could not be saved: "+errorMessage(e),"warn");}
  finally{if(savingRecognitionRun===run)savingRecognitionRun=-1;}
}
function startRecognition({retry=false}={}){
  stopRecognition();recognizedText=null;recognizerFailure="";
  let interimTranscript="";
  const Type=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!Type){
    recognizerFailure="Automatic speech recognition is not supported in this browser. Please use the latest Chrome, or use the manual review buttons.";
    showTranscript();enableControls();return;
  }
  const run=recognitionRun, attempt=attemptVersion, wordId=current()?.id, targetMode=practiceMode;
  try{
    recognizer=new Type();
    recognizer.lang="en-US";
    recognizer.interimResults=true;
    recognizer.continuous=false;
    recognizer.maxAlternatives=3;
    recognitionBusy=true;
    showTranscript();enableControls();
    recognizer.onstart=()=>{
      if(run!==recognitionRun||attempt!==attemptVersion)return;
      const el=$("recognitionFeedback");
      el.className="notice";
      el.textContent=`Listening now. Say the ${targetMode} once at a natural pace.`;
    };
    recognizer.onaudiostart=()=>{
      if(run!==recognitionRun||attempt!==attemptVersion)return;
      const el=$("recognitionFeedback");
      el.className="notice";
      el.textContent="Microphone connected. Speak now…";
    };
    recognizer.onspeechstart=()=>{
      if(run!==recognitionRun||attempt!==attemptVersion)return;
      const el=$("recognitionFeedback");
      el.className="notice";
      el.textContent="Speech detected. Keep speaking naturally…";
    };
    recognizer.onresult=event=>{
      if(run!==recognitionRun||attempt!==attemptVersion||wordId!==current()?.id||targetMode!==practiceMode)return;
      let finalText="";
      for(let i=event.resultIndex;i<event.results.length;i++){
        const result=event.results[i];
        const choices=Array.from(result).map(x=>String(x.transcript||"").trim()).filter(Boolean);
        if(result.isFinal&&choices.length){
          finalText=choices.find(x=>isRecognitionMatch(x,targetText()))||choices[0];
        }else if(choices.length){
          interimTranscript=choices[0];
        }
      }
      if(finalText){
        recognizedText=finalText;
        recognitionBusy=false;showTranscript();enableControls();
        void saveRecognizedAttempt(run);
      }else if(interimTranscript){
        const el=$("recognitionFeedback");
        el.className="notice";
        el.textContent=`I heard: “${interimTranscript}”…`;
      }
    };
    recognizer.onerror=event=>{
      if(run!==recognitionRun||attempt!==attemptVersion)return;
      const errors={
        "no-speech":"No speech was detected. Press Check my word again, wait until you see “Listening now”, then say the word.",
        "not-allowed":"Chrome blocked microphone access for speech recognition. Allow microphone access for this website in Chrome's site settings.",
        "service-not-allowed":"Chrome's speech recognition service is unavailable. Check your connection and try again.",
        "audio-capture":"The microphone is busy or unavailable. Close other apps using it, then try again.",
        "network":"Chrome could not reach its speech recognition service. Check your internet connection.",
        "language-not-supported":"English speech recognition is unavailable on this device."
      };
      recognizerFailure=errors[event.error]||`Speech recognition stopped (${event.error}). Please try again.`;
      recognitionBusy=false;showTranscript();enableControls();
    };
    recognizer.onend=()=>{
      if(run!==recognitionRun||attempt!==attemptVersion)return;
      if(recognizedText===null&&interimTranscript){
        recognizedText=interimTranscript;
        void saveRecognizedAttempt(run);
      }
      recognitionBusy=false;
      if(recognizedText===null&&!recognizerFailure)recognizerFailure="The browser did not return a transcript. Try again and wait for “Listening now” before speaking.";
      showTranscript();enableControls();
    };
    recognizer.start();
  }catch(e){
    recognitionBusy=false;
    recognizerFailure=`Couldn't start speech recognition (${e?.name||"browser error"}). Check Chrome's microphone permission and try again.`;
    showTranscript();enableControls();
  }
}
async function getRecordedAudioTranscriber(){
  if(!asrPipelinePromise){
    asrPipelinePromise=(async()=>{
      // Run Whisper Tiny English in this browser. The recording itself is not uploaded.
      const {pipeline,env}=await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1");
      if(env)env.allowLocalModels=false;
      return pipeline("automatic-speech-recognition","onnx-community/whisper-tiny.en",{dtype:"q8"});
    })().catch(error=>{asrPipelinePromise=null;throw error;});
  }
  return asrPipelinePromise;
}
async function checkWordAgain(){
  if(!recordingForCurrent())return notify("Record the "+practiceMode+" first.","warn");
  if(recorder?.state==="recording")return notify("Press Stop before checking the recording.","warn");
  if(recognitionBusy)return;
  if(recordingStats&&recordingStats.peak<0.004){
    recognizerFailure="This recording is almost silent, so the speech result would be unreliable. Choose another microphone, check its input level, and record again.";
    showTranscript();enableControls();
    return notify("No clear microphone signal was captured. I did not send silence to speech recognition.","warn");
  }
  stopRecognition();
  const run=recognitionRun, attempt=attemptVersion, wordId=current()?.id;
  const targetMode=practiceMode, audioURL=recordingURL;
  recognizedText=null;recognizerFailure="";recognitionBusy=true;
  showTranscript();enableControls();
  notify("Preparing the saved-recording checker. First use downloads the small English model; this may take a minute.");
  try{
    const transcriber=await getRecordedAudioTranscriber();
    if(run!==recognitionRun||attempt!==attemptVersion||wordId!==current()?.id||targetMode!==practiceMode||audioURL!==recordingURL)return;
    notify("Analysing the recording you already made…");
    // whisper-tiny.en is English-only; its generation config already supplies task and language.
    // Passing {language, task} makes Transformers.js reject this model.
    const output=await transcriber(audioURL);
    if(run!==recognitionRun||attempt!==attemptVersion||wordId!==current()?.id||targetMode!==practiceMode||audioURL!==recordingURL)return;
    const transcript=String(Array.isArray(output)?output[0]?.text:output?.text||"").trim();
    if(!transcript){
      recognizerFailure="I couldn't make out that recording. Try recording again, speaking clearly and leaving a short pause before pressing Stop.";
      recognitionBusy=false;showTranscript();enableControls();return;
    }
    recognizedText=transcript;recognizerFailure="";recognitionBusy=false;
    showTranscript();enableControls();
    await saveRecognizedAttempt(run);
  }catch(error){
    if(run!==recognitionRun)return;
    recognitionBusy=false;
    recognizerFailure="The saved recording could not be analysed: "+errorMessage(error)+". Check your internet connection and try again.";
    showTranscript();enableControls();
    notify("The recording check failed. Your audio is still available to replay.","warn");
  }
}

async function toggleRecord(){
  if(recorder?.state==="recording"){recorder.stop();$("record").textContent="🎤 Record";return;}
  if(!current())return;
  if(!navigator.mediaDevices?.getUserMedia||typeof MediaRecorder==="undefined")return notify("Microphone recording requires HTTPS or localhost in a supported browser.","warn");
  discardAudio();let pending;
  try{
    pending=await acquireMicrophone();
    const activeTrack=pending.getAudioTracks()[0];
    const activeId=activeTrack?.getSettings?.().deviceId||"";
    await refreshMicrophoneChoices(activeId);
  }
  catch{return notify("Microphone not available or permission denied.","warn");}
  stream=pending;let chunks=[];let local;
  try{
    const preferredTypes=["audio/webm;codecs=opus","audio/webm","audio/mp4"];
    const supportedType=preferredTypes.find(type=>MediaRecorder.isTypeSupported?.(type));
    local=supportedType?new MediaRecorder(stream,{mimeType:supportedType}):new MediaRecorder(stream);
  }catch{pending.getTracks().forEach(t=>t.stop());return notify("Unsupported recording format.","warn");}
  recorder=local;attemptVersion++;const thisId=current().id, thisMode=practiceMode;
  local.ondataavailable=e=>{if(e.data?.size)chunks.push(e.data);};
  local.onstop=async()=>{
    stopMicMeter();
    pending.getTracks().forEach(t=>t.stop());stream=null;
    const blob=new Blob(chunks,{type:local.mimeType||chunks[0]?.type||"audio/webm"});
    if(blob.size&&thisId===current()?.id){
      recordingBlob=blob;
      recordingStats=await measureRecordingLevel(blob).catch(()=>null);
      if(recordingURL)URL.revokeObjectURL(recordingURL);
      recordingURL=URL.createObjectURL(blob);recordedFor=thisId+"|"+thisMode;
      playbackAudio.pause();
      playbackAudio.muted=false;playbackAudio.volume=1;playbackAudio.playbackRate=1;
      playbackAudio.src=recordingURL;
      playbackAudio.preload="auto";
      playbackAudio.hidden=false;
      playbackAudio.load();
      playbackAudio.onerror=()=>notify("The recording was captured, but this browser could not decode its audio. Try the backup playback button.", "warn");
      if(mode==="lesson")lessonPracticed.add(thisId);
      $("replay").disabled=false;
      updateLessonStatus();
      recognitionBusy=false;
      recognizerFailure="Your recording is ready. Press Check my "+thisMode+" to analyse this recording. You do not need to speak again.";
      const kb=Math.max(1,Math.round(blob.size/1024));
      const measured=recordingStats?.level??micPeakLevel;
      const meter=$("micLevelText");
      if(meter)meter.textContent=recordingStats
        ?`Captured ${kb} KB · audio peak ${recordingStats.level}% · ${recordingStats.duration.toFixed(1)}s`
        :`Captured ${kb} KB · live mic peak ${micPeakLevel}%`;
      notify(measured<2
        ? "This recording is almost silent. Choose another microphone from the list, then record again."
        : "Recording saved. Use My voice or the player to hear it.", "ok");
      showTranscript();enableControls();
    }else notify("No usable recording was captured.","warn");
  };
  await startMicMeter(pending);
  local.start(250);$("record").textContent="■ Stop";
  notify(`Recording… say the ${practiceMode}, then press Stop. Watch the microphone meter to confirm your voice is being picked up.`);
}
async function playRecordingWithWebAudio(){
  if(!recordingBlob)throw new Error("The recording data is missing.");
  const Ctx=window.AudioContext||window.webkitAudioContext;
  if(!Ctx)throw new Error("Backup audio playback is not supported in this browser.");
  const ctx=new Ctx();
  try{
    await ctx.resume();
    const buffer=await ctx.decodeAudioData(await recordingBlob.arrayBuffer());
    const source=ctx.createBufferSource();
    const gain=ctx.createGain();gain.gain.value=1;
    source.buffer=buffer;source.connect(gain);gain.connect(ctx.destination);
    source.onended=()=>ctx.close().catch(()=>{});
    source.start(0);
  }catch(error){ctx.close().catch(()=>{});throw error;}
}
async function replay(){
  if(!recordingForCurrent()||!recordingURL||!recordingBlob)return notify("Record first.","warn");
  if(!playbackAudio)return notify("The audio player is unavailable. Please refresh and record again.","warn");
  playbackAudio.hidden=false;
  playbackAudio.muted=false;playbackAudio.defaultMuted=false;
  playbackAudio.volume=1;playbackAudio.playbackRate=1;
  try{
    playbackAudio.pause();
    try{playbackAudio.currentTime=0;}catch{}
    await playbackAudio.play();
    notify("Playing your recording at full volume.","ok");
  }catch(error){
    try{
      await playRecordingWithWebAudio();
      notify("Using backup audio playback for your recording.","ok");
    }catch(fallbackError){
      notify("Playback failed: "+errorMessage(fallbackError)+". Check your Mac output volume and try the speaker test.", "warn");
    }
  }
}
async function testSpeakers(){
  const Ctx=window.AudioContext||window.webkitAudioContext;
  if(!Ctx)return notify("This browser does not support the speaker test.","warn");
  let ctx;
  try{
    ctx=new Ctx();await ctx.resume();
    const oscillator=ctx.createOscillator(),gain=ctx.createGain();
    oscillator.type="sine";oscillator.frequency.value=660;
    gain.gain.setValueAtTime(0.0001,ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.09,ctx.currentTime+0.04);
    gain.gain.setTargetAtTime(0.0001,ctx.currentTime+0.25,0.08);
    oscillator.connect(gain);gain.connect(ctx.destination);
    oscillator.start();oscillator.stop(ctx.currentTime+0.6);
    oscillator.onended=()=>ctx.close().catch(()=>{});
    notify("A short speaker test tone is playing. If you hear it, sound output is working.","ok");
  }catch(error){
    if(ctx)ctx.close().catch(()=>{});
    notify("Speaker test could not play: "+errorMessage(error),"warn");
  }
}
function step(direction){
  if(recorder?.state==="recording")return notify("Stop recording before changing words.","warn");
  if(!wordList.length)return;
  attemptVersion++;stopRecognition();
  if(mode==="lesson"){
    if(direction>0&&index===wordList.length-1){
      if(lessonPracticed.size===wordList.length)return completeLesson();
      const firstMissing=wordList.findIndex(w=>!lessonPracticed.has(w.id));
      index=firstMissing<0?0:firstMissing;
      displayWord();notify("Record each word once to finish. You can retry any word.","warn");return;
    }
    index=Math.max(0,Math.min(wordList.length-1,index+direction));
  }else index=(index+direction+wordList.length)%wordList.length;
  displayWord();
}
function startSaved(){
  if(!user)return showCloud("Sign in to practise saved words.",true);
  const list=words.filter(w=>savedIds.has(w.id));
  if(!list.length)return showCloud("There are no published saved words to practise.",true);
  mode="saved";practiceMode="word";wordList=list;index=0;displayWord();navigate("practice");
}
function markdownReport(){
  if(!user)return showCloud("Sign in to export your history.",true);
  const stamp=new Date().toISOString().slice(0,10);
  const rows=latestRows.map(a=>`| ${(a.practice_words?.word||a.word_id).replace(/\|/g,"/")} | ${a.review==="close"?"Sounds close":"Needs practice"} | ${a.created_at.slice(0,10)} |`);
  const md=["# ClearSpeak Practice Report","",`Generated: ${stamp}`,`Account: ${user.email||"signed-in learner"}`,"",`Attempts recorded: ${totalAttempts}`,`Sounds close: ${closeAttempts}`,`Saved words: ${savedIds.size}`,"","## Most recent loaded attempts (maximum 10 per page)","| Word | My review | Date |","| --- | --- | --- |",...rows].join("\n");
  const url=URL.createObjectURL(new Blob([md],{type:"text/markdown;charset=utf-8"}));
  const a=document.createElement("a");a.href=url;a.download=`clearspeak-report-${stamp}.md`;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1500);
}
async function clearAll(){
  // History is deliberately append-only under Skill 5; no bulk erase from client.
  showCloud("Practice history is append-only for evidence. You can remove individual saved words or request account/data deletion from the project owner.");
}
function hook(){
  playbackAudio=$("voicePlayback");
  document.querySelectorAll("nav button").forEach(b=>b.addEventListener("click",()=>navigate(b.dataset.page)));
  $("startPractice").onclick=startQuickLesson;
  $("openSaved").onclick=()=>navigate("progress");
  $("playModel").onclick=playModel;$("record").onclick=toggleRecord;$("replay").onclick=replay;
  $("testSpeakers").onclick=testSpeakers;
  $("micInput").onchange=()=>{
    micSelectionWasManual=true;
    selectedMicDeviceId=$("micInput").value;
    const selected=$("micInput").selectedOptions[0]?.textContent||"System default microphone";
    if(isVirtualMicrophoneLabel(selected)){
      notify("That is a virtual audio device. Choose your computer's built-in microphone if available.","warn");
    }else{
      notify("Microphone selected: "+selected+". Record a short test to check its input level.");
    }
  };
  $("refreshMicInputs").onclick=()=>refreshMicrophoneChoices().then(()=>notify("Microphone list refreshed."));
  refreshMicrophoneChoices();
  navigator.mediaDevices?.addEventListener?.("devicechange",()=>refreshMicrophoneChoices());
  $("checkWord").onclick=checkWordAgain;
  $("wordMode").onclick=()=>setPracticeMode("word");
  $("sentenceMode").onclick=()=>setPracticeMode("sentence");
  $("finishLesson").onclick=completeLesson;
  $("continueLesson").onclick=()=>startLesson(lessonAt+1<lessons.length?lessonAt+1:0);
  $("finishToday").onclick=()=>navigate("goodbye");
  $("goodbyeHome").onclick=()=>navigate("home");
  $("goodbyeProgress").onclick=()=>navigate("progress");
  $("markGood").onclick=()=>review("close");$("markWeak").onclick=()=>review("practice");
  $("saveWeak").onclick=saveWeak;$("nextWord").onclick=()=>step(1);$("prevWord").onclick=()=>step(-1);
  $("practiceSaved").onclick=startSaved;$("downloadReport").onclick=markdownReport;
  $("clearProgress").textContent="About deleting my data";$("clearProgress").onclick=clearAll;
  $("signIn").onclick=signIn;$("signUp").onclick=signUp;$("signOut").onclick=signOut;
  $("olderAttempts").onclick=async()=>{try{await loadHistory();renderProgress();}catch(e){showCloud(errorMessage(e),true);}};
}
async function init(){
  hook();displayWord();
  if(!db){showCloud("Setup needed: create a Supabase project, run supabase-schema.sql, then fill config.js with your public URL/key. See README.md.",true);return;}
  const {data:{session},error}=await db.auth.getSession();
  if(error)showCloud(errorMessage(error),true);
  // Listen for changes, including email verification and signing out.
  db.auth.onAuthStateChange((_event,newSession)=>{setTimeout(()=>onSession(newSession),0);});
  await loadWords();
  await onSession(session);
}
init().catch(e=>showCloud("App setup error: "+errorMessage(e),true));